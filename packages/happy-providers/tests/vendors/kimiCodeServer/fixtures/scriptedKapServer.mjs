// A stand-in for `kimi web --json`: prints the ready line, then serves REST and a WebSocket at
// /api/v1/ws. KAP_SCRIPT (JSON) shapes it: { version, rest: {"GET /path": envelope}, ping,
// silent, echoToken, exitAfterMs }. KAP_TOKEN is the bearer token. `GET /_log` reports what the
// sockets received: { pongs, subscribes: [[connection, session_id]] }.
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const script = JSON.parse(process.env.KAP_SCRIPT ?? "{}");
const token = process.env.KAP_TOKEN ?? "tok";
const log = { pongs: 0, subscribes: [] };
let connections = 0;

const http = createServer((req, res) => {
    const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { code: 401 });
    const key = `${req.method} ${req.url}`;
    if (key === "GET /_log") return send(200, { code: 0, data: log, message: "" });
    send(200, script.rest?.[key] ?? { code: 40401, data: null, message: `no route ${key}` });
});
const wss = new WebSocketServer({ noServer: true });
http.on("upgrade", (req, socket, head) => {
    if (req.url !== "/api/v1/ws" || req.headers.authorization !== `Bearer ${token}`) {
        socket.destroy();
        return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
        const connection = ++connections;
        if (script.ping) ws.send(JSON.stringify({ type: "ping" }));
        ws.on("message", (raw) => {
            const message = JSON.parse(String(raw));
            if (message.type === "pong") return void log.pongs++;
            if (script.silent) {
                if (message.type === "subscribe")
                    log.subscribes.push([connection, message.session_id]);
                if (connection > 1) reply(ws, message);
                return;
            }
            if (message.type === "subscribe") log.subscribes.push([connection, message.session_id]);
            setTimeout(() => reply(ws, message), message.delay_ms ?? 0);
        });
    });
});
function reply(ws, message) {
    ws.send(
        JSON.stringify({
            type: "response",
            request_id: message.request_id,
            code: 0,
            msg: "success",
            echo: message.value,
        }),
    );
    if (message.type === "subscribe") {
        ws.send(JSON.stringify({ type: "turns", session_id: message.session_id }));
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
if (script.exitAfterMs !== undefined) setTimeout(() => process.exit(3), script.exitAfterMs);
