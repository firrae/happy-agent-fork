import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AcpConnection } from "@/protocol/acp/AcpConnection.js";
import { kimiCodeServerConnect } from "@/vendors/kimiCodeServer/kimiCodeServerConnect.js";

const SERVER = fileURLToPath(new URL("./fixtures/scriptedKapServer.mjs", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const S = "s1";
const SESSIONS = `/api/v1/sessions/${S}`;

type Json = Record<string, any>;
interface Harness {
    readonly connection: AcpConnection;
    readonly conn: Required<AcpConnection["conn"]>;
    readonly realHome: string;
    readonly updates: acp.SessionUpdate[];
    events(): Json[];
}

const ok = (data: unknown): Json => ({ code: 0, data, message: "" });
const MODELS = ok({
    items: [
        {
            provider: "kimi-code",
            model: "k3",
            display_name: "K3",
            max_context_size: 1_048_576,
            support_efforts: ["low", "high", "max"],
            default_effort: "high",
        },
        {
            provider: "kimi-code",
            model: "kimi-for-coding-highspeed",
            display_name: "Highspeed",
            max_context_size: 262_144,
            support_efforts: [],
        },
    ],
});

const turnStarted = (turn: string): Json => ({
    type: "turn.started",
    session_id: S,
    agent_id: "main",
    turn: { turn_id: turn, status: "running" },
});
/** The user message a turn opens with; "$prompt_id" becomes the id the driver sent. */
const opener = (turn: string): Json => ({
    type: "item.ended",
    session_id: S,
    agent_id: "main",
    turn_id: turn,
    item: { type: "user_message", item_id: "$prompt_id", prompt_ids: ["$prompt_id"] },
});
/** A user message carrying `id` (a literal, or "$prompt_id" / "$last_prompt_id") in `turn`. */
const message = (turn: string, id: string): Json => ({
    type: "item.ended",
    session_id: S,
    agent_id: "main",
    turn_id: turn,
    item: { type: "user_message", item_id: id, prompt_ids: [id] },
});
const turnEnded = (turn: string, outcome = "completed", extra: Json = {}): Json => ({
    type: "turn.ended",
    session_id: S,
    agent_id: "main",
    turn: { turn_id: turn, status: "ended", outcome, ...extra },
});
const usage = (input_other: number, output: number, read = 0, write = 0): Json => ({
    usage: { input_other, output, input_cache_read: read, input_cache_creation: write },
});
/** Routed as a usage update, so its arrival at the client shows every earlier frame was handled. */
const MARKER: Json = {
    type: "context",
    session_id: S,
    agent_id: "main",
    context_tokens: 4242,
    max_context_tokens: 8484,
};
const task = (task_id: string, status = "running"): Json => ({
    type: "task",
    session_id: S,
    agent_id: "main",
    task_id,
    kind: "shell",
    status,
    detached: false,
});
const bridge = (name: string): acp.McpServer => ({
    type: "http",
    name,
    url: "http://127.0.0.1:9/mcp",
    headers: [{ name: "Authorization", value: "Bearer bridge-secret" }],
});

function script(on: Json = {}, rest: Json = {}): Json {
    return {
        agent: {
            status: "idle",
            model: "kimi-code/k3",
            thinking: "high",
            permission_mode: "manual",
            plan_mode: false,
        },
        rest: {
            "GET /api/v1/meta": ok({ kimi_agent_protocol_version: "1.0.0" }),
            "GET /api/v1/models": MODELS,
            "POST /api/v1/sessions": ok({ id: S }),
            [`POST ${SESSIONS}/profile`]: ok({}),
            [`POST ${SESSIONS}/prompts`]: ok({ status: "running" }),
            [`POST ${SESSIONS}/steer`]: ok({ status: "running" }),
            [`POST ${SESSIONS}:cancel`]: ok({}),
            [`POST ${SESSIONS}:wait`]: ok({}),
            ...rest,
        },
        on,
    };
}

const connections: AcpConnection[] = [];
afterEach(() => {
    for (const connection of connections.splice(0)) connection.terminate();
});

async function connect(
    kap: Json,
    requestPermission: acp.Client["requestPermission"] = async () => ({
        outcome: { outcome: "cancelled" },
    }),
): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), "kimi-connect-"));
    // `kimi` is launched by name with fixed arguments, so the scripted server hides behind a wrapper.
    const command = join(dir, "kimi");
    writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${SERVER}"\n`);
    chmodSync(command, 0o755);
    const log = join(dir, "log.jsonl");
    const realHome = mkdtempSync(join(tmpdir(), "kimi-real-home-"));
    const updates: acp.SessionUpdate[] = [];
    const client = {
        requestPermission,
        sessionUpdate: async (params: acp.SessionNotification) => void updates.push(params.update),
    } as acp.Client;
    const connection = await kimiCodeServerConnect({
        command,
        args: ["ignored"],
        env: {
            KAP_SCRIPT: JSON.stringify(kap),
            KAP_TOKEN: "kap-secret",
            KAP_LOG: log,
            KIMI_CODE_HOME: realHome,
        },
    })(dir, client);
    connections.push(connection);
    return {
        connection,
        conn: connection.conn as Harness["conn"],
        realHome,
        updates,
        events: () =>
            existsSync(log)
                ? readFileSync(log, "utf8")
                      .split("\n")
                      .filter(Boolean)
                      .map((line) => JSON.parse(line) as Json)
                : [],
    };
}

const rests = (h: Harness, url: string): Json[] =>
    h.events().filter((e) => e.kind === "rest" && e.url === url);
const commands = (h: Harness, type: string): Json[] =>
    h
        .events()
        .filter((e) => e.kind === "ws" && e.message.type === type)
        .map((e) => e.message);
const starts = (h: Harness): Json[] => h.events().filter((e) => e.kind === "start");
const marked = (h: Harness): Promise<void> =>
    vi.waitFor(() =>
        expect(h.updates).toContainEqual(expect.objectContaining({ used: MARKER.context_tokens })),
    );

async function open(h: Harness, mcpServers: acp.McpServer[] = []): Promise<string> {
    const { sessionId } = await h.conn.newSession({ cwd: tmpdir(), mcpServers });
    return sessionId;
}
const say = (text: string): acp.ContentBlock[] => [{ type: "text", text }];

describe("kimiCodeServerConnect", () => {
    it("starts kimi web lazily with the overlay holding the session's bridge", async () => {
        const h = await connect(script());
        expect(h.connection.init.agentCapabilities).toMatchObject({
            sessionCapabilities: { resume: {} },
            mcpCapabilities: { http: true },
            promptCapabilities: { image: true },
        });
        expect(starts(h)).toEqual([]);
        await open(h, [bridge("happy")]);
        const [start] = starts(h);
        expect(start).toMatchObject({ noUpdate: "1", mcp: ["happy"] });
        expect(start!.home).not.toBe(h.realHome);
        expect(start!.lock).toBeUndefined();
        expect(h.connection.stderr()).not.toContain("bridge-secret");
    });

    it("creates a session with the mapped agent_config and subscribes to it", async () => {
        const h = await connect(script());
        const { sessionId, configOptions } = await h.conn.newSession({
            cwd: tmpdir(),
            mcpServers: [],
        });
        expect(sessionId).toBe(S);
        expect(rests(h, "/api/v1/sessions")[0]!.body).toEqual({
            cwd: tmpdir(),
            agent_config: { permission_mode: "manual", plan_mode: false },
        });
        expect(commands(h, "subscribe")).toMatchObject([{ session_id: S }]);
        expect(configOptions?.map((o) => o.id)).toEqual(["model", "thinking", "mode"]);
        expect(configOptions?.[0]).toMatchObject({
            currentValue: "kimi-code/k3",
            options: [
                {
                    value: "kimi-code/k3",
                    _meta: {
                        efforts: ["low", "high", "max"],
                        defaultEffort: "high",
                        contextWindow: 1_048_576,
                    },
                },
                {
                    value: "kimi-code/kimi-for-coding-highspeed",
                    _meta: { efforts: [], contextWindow: 262_144 },
                },
            ],
        });
    });

    it("refuses a KAP major other than 1 reported by /meta", async () => {
        const h = await connect(
            script({}, { "GET /api/v1/meta": ok({ kimi_agent_protocol_version: "2.0.0" }) }),
        );
        await expect(open(h)).rejects.toThrow(/KAP 2\.0\.0 is not supported/);
    });

    it("resolves a prompt with end_turn and summed usage when the turn completes", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: [
                    {
                        frames: [
                            // Kimi's own turn, woken by a background task: it counts for nothing.
                            turnStarted("tA"),
                            turnEnded("tA", "failed", {
                                error: { code: "x", message: "not ours" },
                            }),
                            turnStarted("t1"),
                            opener("t1"),
                            turnEnded("t1", "completed", usage(10, 7, 100, 5)),
                        ],
                    },
                    { frames: [turnStarted("t2"), opener("t2"), turnEnded("t2", "interrupted")] },
                    {
                        frames: [
                            turnStarted("t3"),
                            opener("t3"),
                            turnEnded("t3", "failed", {
                                error: { code: "quota", message: "Quota exceeded" },
                            }),
                        ],
                    },
                ],
            }),
        );
        const sessionId = await open(h);
        expect(await h.conn.prompt({ sessionId, prompt: say("hi") })).toEqual({
            stopReason: "end_turn",
            usage: {
                inputTokens: 115,
                outputTokens: 7,
                cachedReadTokens: 100,
                cachedWriteTokens: 5,
                totalTokens: 122,
            },
        });
        expect(rests(h, `${SESSIONS}/prompts`)[0]!.body).toMatchObject({
            content: [{ type: "text", text: "hi" }],
        });
        expect(await h.conn.prompt({ sessionId, prompt: say("again") })).toMatchObject({
            stopReason: "cancelled",
        });
        await expect(h.conn.prompt({ sessionId, prompt: say("fail") })).rejects.toThrow(
            "Quota exceeded",
        );
    });

    it("keeps one prompt open across the continuation turn a steer opens", async () => {
        const q1b = readFileSync(join(FIXTURES, "q1b-frames.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { t: number; frame: Json })
            // The subscribe snapshot and the spike's own command replies are not part of the turn.
            .filter(({ t, frame }) => t > 0.05 && frame.type !== "response");
        const original = q1b.find(({ frame }) => frame.session_id)!.frame.session_id as string;
        const rewrite = (frame: Json, id: string): Json =>
            JSON.parse(
                JSON.stringify(frame).replaceAll(original, S).replaceAll(`"${id}"`, '"$prompt_id"'),
            );
        const promptFrames = q1b
            .filter(({ t }) => t < 4.7)
            .map(({ frame }) => rewrite(frame, "q1b"));
        // Turn 1 ends and turn 2 opens with the steer at once; /steer answers later, then turn 2 runs.
        const steerFrames = q1b
            .filter(({ t }) => t >= 4.7)
            .map(({ t, frame }) => ({
                after_ms: t <= 4.747 ? 0 : 150,
                frame: rewrite(frame, "steer-1"),
            }));
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: { frames: [...promptFrames, MARKER] },
                [`POST ${SESSIONS}/steer`]: { delay_ms: 50, frames: steerFrames },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("sleep") });
        await marked(h);
        expect(
            await h.conn.steer({ sessionId, prompt: say("Stop sleeping and print DONE.") }),
        ).toBe(true);
        // Both turns' usage: the prompt ended with turn 2, not turn 1.
        expect((await prompt).usage).toMatchObject({
            inputTokens: 2034 + 11264 + 364 + 13056,
            outputTokens: 81 + 55,
        });
        expect(commands(h, "task.background")).toMatchObject([{ task_id: "bash-qx3de8v3" }]);
    });

    it("steers without waiting for /steer to answer and backgrounds the running shell task", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: {
                    frames: [
                        turnStarted("t1"),
                        opener("t1"),
                        task("bash-a"),
                        task("bash-b"),
                        MARKER,
                    ],
                },
                [`POST ${SESSIONS}/steer`]: { delay_ms: 5_000 },
            }),
        );
        const sessionId = await open(h);
        void h.conn.prompt({ sessionId, prompt: say("build") }).catch(() => undefined);
        await marked(h);
        const before = Date.now();
        expect(await h.conn.steer({ sessionId, prompt: say("stop") })).toBe(true);
        expect(Date.now() - before).toBeLessThan(1_000);
        await vi.waitFor(() => {
            expect(commands(h, "task.background")).toMatchObject([
                { session_id: S, agent_id: "main", task_id: "bash-b" },
            ]);
            expect(rests(h, `${SESSIONS}/steer`)[0]!.body).toMatchObject({
                content: [{ type: "text", text: "stop" }],
            });
        });
    });

    it("never resolves a prompt while a /steer POST is in flight", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: { frames: [turnStarted("t1"), opener("t1"), MARKER] },
                // The turn ends the moment the steer is sent, long before /steer answers.
                [`POST ${SESSIONS}/steer`]: { delay_ms: 300, frames: [turnEnded("t1")] },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("work") });
        await marked(h);
        const steered = Date.now();
        expect(await h.conn.steer({ sessionId, prompt: say("more") })).toBe(true);
        expect(await prompt).toMatchObject({ stopReason: "end_turn" });
        expect(Date.now() - steered).toBeGreaterThanOrEqual(280);
    });

    it("holds the prompt for an accepted steer whose turn starts after the settle window", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: {
                    frames: [turnStarted("t1"), opener("t1"), MARKER],
                },
                // /steer answers at once and the turn ends; the steer's own turn opens 150 ms later.
                [`POST ${SESSIONS}/steer`]: {
                    frames: [
                        turnEnded("t1", "completed", usage(1, 1)),
                        { after_ms: 150, frame: turnStarted("t2") },
                        { after_ms: 150, frame: opener("t2") },
                        { after_ms: 200, frame: turnEnded("t2", "completed", usage(10, 20)) },
                    ],
                },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("work") });
        await marked(h);
        expect(await h.conn.steer({ sessionId, prompt: say("more") })).toBe(true);
        expect((await prompt).usage).toMatchObject({ inputTokens: 11, outputTokens: 21 });
    });

    it("fails the open prompt when /steer fails, instead of losing the message", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: { frames: [turnStarted("t1"), opener("t1"), MARKER] },
                [`POST ${SESSIONS}/steer`]: {
                    reply: { code: 40001, data: null, message: "content: bad steer" },
                },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("work") });
        await marked(h);
        expect(await h.conn.steer({ sessionId, prompt: say("more") })).toBe(true);
        await expect(prompt).rejects.toThrow(/bad steer/);
        // Nothing was resent as a new prompt.
        expect(rests(h, `${SESSIONS}/prompts`)).toHaveLength(1);
    });

    it("resumes without changing the session's own settings", async () => {
        const h = await connect(
            script(
                {},
                {
                    [`POST ${SESSIONS}/profile`]: ok({
                        session: { id: S },
                        agent: {
                            model: "kimi-code/k3",
                            permission_mode: "manual",
                            plan_mode: true,
                        },
                    }),
                },
            ),
        );
        const { configOptions } = await h.conn.resumeSession({
            sessionId: S,
            cwd: tmpdir(),
            mcpServers: [],
        });
        // An empty agent_config claims the lock and changes nothing; plan mode stays on.
        expect(rests(h, `${SESSIONS}/profile`).map((e) => e.body)).toEqual([{ agent_config: {} }]);
        expect(configOptions?.find((o) => o.id === "mode")?.currentValue).toBe("plan");
        expect(commands(h, "subscribe")).toMatchObject([{ session_id: S }]);
    });

    it("lets go of the previous session when another one opens", async () => {
        const h = await connect(
            script({
                "POST /api/v1/sessions": [{ reply: ok({ id: S }) }, { reply: ok({ id: "s2" }) }],
            }),
        );
        await open(h);
        expect(await open(h)).toBe("s2");
        await vi.waitFor(() =>
            expect(commands(h, "unsubscribe")).toMatchObject([{ session_id: S }]),
        );
        await expect(h.conn.prompt({ sessionId: S, prompt: say("old") })).rejects.toThrow(
            /No Kimi Code session/,
        );
    });

    it("keeps the prompt when a /steer request is lost rather than refused", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: { frames: [turnStarted("t1"), opener("t1"), MARKER] },
                // The request dies without a KAP answer; Kimi still finishes the turn.
                [`POST ${SESSIONS}/steer`]: {
                    hangup: true,
                    frames: [{ after_ms: 100, frame: turnEnded("t1", "completed", usage(1, 2)) }],
                },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("work") });
        await marked(h);
        expect(await h.conn.steer({ sessionId, prompt: say("more") })).toBe(true);
        expect(await prompt).toMatchObject({ stopReason: "end_turn", usage: { outputTokens: 2 } });
    });

    it("does not end a queued prompt when its steer lands in Kimi's own turn", async () => {
        const h = await connect(
            script({
                // Kimi is busy with a turn of its own, so the prompt is queued behind it.
                [`POST ${SESSIONS}/prompts`]: {
                    reply: ok({ status: "queued" }),
                    frames: [turnStarted("tA"), MARKER],
                },
                [`POST ${SESSIONS}/steer`]: {
                    frames: [
                        message("tA", "$prompt_id"),
                        turnEnded("tA", "completed", usage(1, 1)),
                        // The queued prompt runs only now.
                        { after_ms: 300, frame: turnStarted("tB") },
                        { after_ms: 300, frame: message("tB", "$last_prompt_id") },
                        { after_ms: 350, frame: turnEnded("tB", "completed", usage(10, 20)) },
                    ],
                },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("queued") });
        await marked(h);
        const steered = Date.now();
        expect(await h.conn.steer({ sessionId, prompt: say("also") })).toBe(true);
        expect((await prompt).usage).toMatchObject({ inputTokens: 11, outputTokens: 21 });
        expect(Date.now() - steered).toBeGreaterThanOrEqual(330);
    });

    it("fails a prompt Kimi answers with status failed", async () => {
        const h = await connect(
            script({}, { [`POST ${SESSIONS}/prompts`]: ok({ status: "failed" }) }),
        );
        const sessionId = await open(h);
        await expect(h.conn.prompt({ sessionId, prompt: say("x") })).rejects.toThrow(
            /could not take the prompt/,
        );
    });

    it("cancels a turn Kimi started on its own, with no prompt open", async () => {
        const h = await connect(script());
        const sessionId = await open(h);
        await h.conn.cancel({ sessionId });
        expect(rests(h, `${SESSIONS}:cancel`).map((e) => e.body)).toEqual([
            { agent_id: "main", include_background: true },
        ]);
    });

    it("returns false from steer when no turn is running", async () => {
        const h = await connect(script());
        const sessionId = await open(h);
        expect(await h.conn.steer({ sessionId, prompt: say("late") })).toBe(false);
        expect(rests(h, `${SESSIONS}/steer`)).toEqual([]);
    });

    it("reports a session lock as a plain error", async () => {
        const h = await connect(
            script(
                {},
                {
                    "POST /api/v1/sessions/s9/profile": {
                        code: 40931,
                        data: null,
                        message: "Session is in use by another Kimi Code Web instance",
                    },
                },
            ),
        );
        await expect(
            h.conn.resumeSession({ sessionId: "s9", cwd: tmpdir(), mcpServers: [] }),
        ).rejects.toThrow(/open in another Kimi Code window/);
        expect(h.events().filter((e) => String(e.url).includes(":takeover"))).toEqual([]);
        expect(commands(h, "subscribe")).toEqual([]);
    });

    it("applies model, thinking and mode changes through the session profile", async () => {
        const h = await connect(script());
        const sessionId = await open(h);
        const set = (configId: string, value: string) =>
            h.conn.setSessionConfigOption({ sessionId, configId, value });
        await set("mode", "plan");
        const highspeed = await set("model", "kimi-code/kimi-for-coding-highspeed");
        // The session's "high" does not carry over to a model without efforts.
        expect(highspeed.configOptions[1]!.currentValue).toBe("");
        // Highspeed takes no effort, so this one is dropped.
        await set("thinking", "high");
        const k3 = await set("model", "kimi-code/k3");
        expect(k3.configOptions[1]!.currentValue).toBe("high");
        const { configOptions } = await set("thinking", "max");
        expect(rests(h, `${SESSIONS}/profile`).map((e) => e.body)).toEqual([
            { agent_config: { permission_mode: "manual", plan_mode: true } },
            { agent_config: { model: "kimi-code/kimi-for-coding-highspeed" } },
            { agent_config: { model: "kimi-code/k3" } },
            { agent_config: { thinking: "max" } },
        ]);
        expect(configOptions.map((o) => o.currentValue)).toEqual(["kimi-code/k3", "max", "plan"]);
    });

    it("cancels with :cancel and resolves the open prompt as cancelled", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: [
                    { frames: [turnStarted("t1"), opener("t1"), MARKER] },
                    { frames: [turnStarted("t2"), opener("t2"), turnEnded("t2")] },
                ],
                // The interrupted turn ends after the prompt was settled; it must touch nothing.
                [`POST ${SESSIONS}:cancel`]: {
                    frames: [{ after_ms: 20, frame: turnEnded("t1", "interrupted") }],
                },
            }),
        );
        const sessionId = await open(h);
        const prompt = h.conn.prompt({ sessionId, prompt: say("long") });
        await marked(h);
        await h.conn.cancel({ sessionId });
        expect(await prompt).toEqual({ stopReason: "cancelled" });
        // Background tasks too: a steer may have backgrounded the command, which would wake Kimi later.
        expect(rests(h, `${SESSIONS}:cancel`).map((e) => e.body)).toEqual([
            { agent_id: "main", include_background: true },
        ]);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await h.conn.prompt({ sessionId, prompt: say("next") })).toMatchObject({
            stopReason: "end_turn",
        });
    });

    it("treats an interaction that already ended as answered", async () => {
        const interaction = {
            type: "interaction",
            session_id: S,
            agent_id: "main",
            interaction_id: "i1",
            status: "pending",
            kind: "approval",
            tool_call_id: "tc1",
            request: { tool_name: "Write", action: "Writing a.txt" },
        };
        const h = await connect(
            script(
                {
                    [`POST ${SESSIONS}/prompts`]: {
                        frames: [
                            turnStarted("t1"),
                            opener("t1"),
                            interaction,
                            { after_ms: 200, frame: turnEnded("t1") },
                        ],
                    },
                },
                {
                    [`POST ${SESSIONS}/interactions/i1`]: {
                        code: 40902,
                        data: null,
                        message: "interaction already ended",
                    },
                },
            ),
            async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
        );
        const sessionId = await open(h);
        expect(await h.conn.prompt({ sessionId, prompt: say("write") })).toMatchObject({
            stopReason: "end_turn",
        });
        expect(rests(h, `${SESSIONS}/interactions/i1`)).toHaveLength(1);
    });

    it("fails the open prompt, settles exited and deletes the overlay when Kimi exits mid-turn", async () => {
        const h = await connect(
            script({
                [`POST ${SESSIONS}/prompts`]: {
                    frames: [turnStarted("t1"), opener("t1")],
                    exit_ms: 100,
                },
            }),
        );
        const sessionId = await open(h);
        await expect(h.conn.prompt({ sessionId, prompt: say("work") })).rejects.toThrow(/exited/);
        expect((await h.connection.exited).message).toMatch(/exited/);
        const home = starts(h)[0]!.home as string;
        await vi.waitFor(() => expect(existsSync(home)).toBe(false));
    });

    it("fails the open prompt when the WebSocket drops mid-turn", async () => {
        const h = await connect({
            ...script({
                [`POST ${SESSIONS}/prompts`]: {
                    frames: [turnStarted("t1"), opener("t1")],
                    drop: true,
                },
            }),
            // The socket never comes back, so no later snapshot could reveal the drop.
            noReconnect: true,
        });
        const sessionId = await open(h);
        await expect(h.conn.prompt({ sessionId, prompt: say("work") })).rejects.toThrow(/dropped/);
        await vi.waitFor(() =>
            expect(rests(h, `${SESSIONS}:cancel`).map((e) => e.body)).toEqual([
                { agent_id: "main", include_background: true },
            ]),
        );
    });

    it("restarts kimi web with a rewritten overlay when the MCP servers change", async () => {
        // The old process takes 300 ms to exit; the new one must not start before it is gone.
        const h = await connect({ ...script(), slowExitMs: 300 });
        await open(h, [bridge("happy-a")]);
        await open(h, [bridge("happy-b")]);
        await open(h, [bridge("happy-b")]);
        const [first, second, ...rest] = starts(h);
        expect(rest).toEqual([]);
        expect(first).toMatchObject({ mcp: ["happy-a"] });
        expect(second).toMatchObject({ mcp: ["happy-b"], noUpdate: "1" });
        expect(second!.pid).not.toBe(first!.pid);
        const order = h.events().map((e) => `${e.kind}:${e.pid}`);
        expect(order.indexOf(`exit:${first!.pid}`)).toBeGreaterThan(-1);
        expect(order.indexOf(`exit:${first!.pid}`)).toBeLessThan(
            order.indexOf(`start:${second!.pid}`),
        );
        await vi.waitFor(() => expect(existsSync(first!.home)).toBe(false));
        expect(existsSync(second!.home)).toBe(true);
    });

    it("stops kimi web, deletes the overlay and settles exited on terminate", async () => {
        const h = await connect(script());
        await open(h, [bridge("happy")]);
        const home = starts(h)[0]!.home as string;
        h.connection.terminate();
        await h.connection.exited;
        expect(existsSync(home)).toBe(false);
    });
});
