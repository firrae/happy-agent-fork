// A stand-in for `kimi web --json`: prints the ready line, then serves REST and a WebSocket at
// /api/v1/ws. KAP_SCRIPT (JSON) shapes it: { version, rest: {"GET /path": envelope}, on, agent,
// ping, silent, echoToken, exitAfterMs }. KAP_TOKEN is the bearer token. `GET /_log` reports what
// the sockets received: { pongs, subscribes: [[connection, session_id]] }.
//
// `on` scripts a reaction per request, keyed "<METHOD> <path>" (REST) or "ws <type>" (WebSocket):
// { reply?, delay_ms?, frames?: [frame | {after_ms, frame}], drop?, exit_ms?, hangup? }, or a list
// of them used in turn per call. "$prompt_id" anywhere in it becomes the request's prompt_id, and
// "$last_prompt_id" the last one /prompts received. Frames go to every socket; `drop` then closes
// the sockets, `exit_ms` exits the process, `hangup` destroys the HTTP request instead of
// answering. `agent` is sent as an `agent` frame on subscribe. `noReconnect` refuses every
// WebSocket after the first; `slowExitMs` delays exiting on SIGTERM. KAP_LOG, when set, gets one
// JSON line per start, request, command and exit (bodies only, never headers).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const script = JSON.parse(process.env.KAP_SCRIPT ?? "{}");
const token = process.env.KAP_TOKEN ?? "tok";
const log = { pongs: 0, subscribes: [] };
const calls = new Map();
let lastPromptId = null;
const sockets = new Set();
let connections = 0;

const record = (event) => {
    if (process.env.KAP_LOG)
        appendFileSync(process.env.KAP_LOG, `${JSON.stringify({ pid: process.pid, ...event })}\n`);
};
const home = process.env.KIMI_CODE_HOME;
const mcp = home && existsSync(join(home, "mcp.json"));
record({
    kind: "start",
    home,
    noUpdate: process.env.KIMI_CODE_NO_AUTO_UPDATE,
    lock: process.env.KIMI_CODE_SESSION_LOCK,
    mcp: mcp
        ? Object.keys(JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")).mcpServers)
        : null,
});

/** The scripted reaction to the nth call of `key`, with "$prompt_id" filled in. */
function reaction(key, body) {
    const entry = script.on?.[key];
    if (entry === undefined) return undefined;
    const n = calls.get(key) ?? 0;
    calls.set(key, n + 1);
    const chosen = Array.isArray(entry) ? entry[Math.min(n, entry.length - 1)] : entry;
    return JSON.parse(
        JSON.stringify(chosen)
            .replaceAll('"$prompt_id"', JSON.stringify(body?.prompt_id ?? null))
            .replaceAll('"$last_prompt_id"', JSON.stringify(lastPromptId)),
    );
}

function react(r) {
    for (const item of r.frames ?? []) {
        const { after_ms, frame } = "frame" in item ? item : { after_ms: 0, frame: item };
        setTimeout(() => {
            for (const ws of sockets) ws.send(JSON.stringify(frame));
        }, after_ms);
    }
    const last = Math.max(0, ...(r.frames ?? []).map((item) => item.after_ms ?? 0));
    if (r.drop) setTimeout(() => sockets.forEach((ws) => ws.terminate()), last + 20);
    if (r.exit_ms !== undefined) setTimeout(() => process.exit(3), r.exit_ms);
}

const http = createServer((req, res) => {
    const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { code: 401 });
    const key = `${req.method} ${req.url}`;
    if (key === "GET /_log") return send(200, { code: 0, data: log, message: "" });
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
        const body = raw === "" ? undefined : JSON.parse(raw);
        record({ kind: "rest", method: req.method, url: req.url, body });
        if (req.url.endsWith("/prompts")) lastPromptId = body?.prompt_id ?? null;
        const r = reaction(key, body);
        if (r !== undefined) {
            react(r);
            if (r.hangup) return void setTimeout(() => req.socket.destroy(), r.delay_ms ?? 0);
            const reply = r.reply ?? { code: 0, data: {}, message: "" };
            return void setTimeout(() => send(200, reply), r.delay_ms ?? 0);
        }
        send(200, script.rest?.[key] ?? { code: 40401, data: null, message: `no route ${key}` });
    });
});
const wss = new WebSocketServer({ noServer: true });
http.on("upgrade", (req, socket, head) => {
    if (req.url !== "/api/v1/ws" || req.headers.authorization !== `Bearer ${token}`) {
        socket.destroy();
        return;
    }
    if (script.noReconnect && connections > 0) {
        socket.destroy();
        return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
        const connection = ++connections;
        sockets.add(ws);
        ws.on("close", () => sockets.delete(ws));
        if (script.ping) ws.send(JSON.stringify({ type: "ping" }));
        ws.on("message", (raw) => {
            const message = JSON.parse(String(raw));
            if (message.type === "pong") return void log.pongs++;
            record({ kind: "ws", message });
            if (script.silent) {
                if (message.type === "subscribe")
                    log.subscribes.push([connection, message.session_id]);
                if (connection > 1) reply(ws, message);
                return;
            }
            if (message.type === "subscribe") log.subscribes.push([connection, message.session_id]);
            const r = reaction(`ws ${message.type}`, message);
            if (r !== undefined) react(r);
            setTimeout(() => reply(ws, message, r?.reply), message.delay_ms ?? r?.delay_ms ?? 0);
        });
    });
});
function reply(ws, message, scripted) {
    ws.send(
        JSON.stringify({
            code: 0,
            msg: "success",
            echo: message.value,
            ...scripted,
            type: "response",
            request_id: message.request_id,
        }),
    );
    if (message.type === "subscribe") {
        const session_id = message.session_id;
        if (script.agent) {
            ws.send(
                JSON.stringify({ type: "agent", session_id, agent_id: "main", ...script.agent }),
            );
        }
        ws.send(JSON.stringify({ type: "turns", session_id }));
    }
}
http.listen(0, "127.0.0.1", () => {
    const { port } = http.address();
    if (script.echoToken) process.stderr.write(`token is ${token}\n`);
    const ready = {
        origin: `http://127.0.0.1:${port}`,
        ws_url: `ws://127.0.0.1:${port}/api/v1/ws`,
        token,
        kimi_agent_protocol_version: script.version ?? "1.0.0",
    };
    for (const key of script.omit ?? []) delete ready[key];
    process.stdout.write(`${JSON.stringify(ready)}\n`);
});
process.on("SIGTERM", () => {
    setTimeout(() => {
        record({ kind: "exit" });
        process.exit(0);
    }, script.slowExitMs ?? 0);
});
if (script.exitAfterMs !== undefined) setTimeout(() => process.exit(3), script.exitAfterMs);
