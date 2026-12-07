import { randomUUID } from "node:crypto";

import type * as acp from "@agentclientprotocol/sdk";

import type {
    AcpAgentConnection,
    AcpConnect,
    AcpConnection,
} from "@/protocol/acp/AcpConnection.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import { kapFrameRouter } from "@/vendors/kimiCodeServer/impl/kapFrameRouter.js";
import {
    KapError,
    startKapServer,
    type KapFrame,
    type KapServer,
} from "@/vendors/kimiCodeServer/impl/kapServer.js";
import {
    createKimiHomeOverlay,
    kimiRealHome,
} from "@/vendors/kimiCodeServer/impl/kimiHomeOverlay.js";

/** Spike rule 2: a continuation turn opens within milliseconds of the turn a steer closed. */
const SETTLE_MS = 50;
/** How long an accepted steer whose continuation turn has not started yet holds the prompt open. */
const UNLANDED_MS = 2_000;
const STOP_WAIT_MS = 2_000;
/** Subscribing answers with a snapshot ending in `turns`; this only bounds a server that never sends it. */
const SNAPSHOT_TIMEOUT_MS = 10_000;
const SESSION_LOCKED = 40931;
const INTERACTION_ENDED = 40902;

/** The B profile's mode values in KAP's `agent_config` terms. */
const MODES = {
    plan: { permission_mode: "manual", plan_mode: true },
    default: { permission_mode: "manual", plan_mode: false },
    auto: { permission_mode: "auto", plan_mode: false },
    yolo: { permission_mode: "yolo", plan_mode: false },
} as const;
type Mode = keyof typeof MODES;
const isMode = (value: string): value is Mode => Object.hasOwn(MODES, value);

type Json = Record<string, any>;

interface KimiModel {
    readonly id: string;
    readonly name: string;
    readonly efforts: readonly string[];
    readonly defaultEffort: string | undefined;
    readonly contextWindow: number;
}

/** One `kimi web` process and the overlay home it runs in. */
interface Runtime {
    readonly server: KapServer;
    readonly overlay: { readonly home: string; remove(): Promise<void> };
    models: readonly KimiModel[];
    /** Set once Happy stops it, so its exit is not a crash. */
    stopped: boolean;
}

/** The open ACP prompt of a session; it may span several KAP turns when steered. */
interface Prompt {
    /** This prompt's own prompt_id. */
    readonly id: string;
    /** Set once a user message carries `id`: until then Kimi has queued it, and it cannot end. */
    landed: boolean;
    /** The prompt_ids whose turns count toward this prompt: its own and its steers'. */
    readonly ids: Set<string>;
    /** Steers sent whose user message has not been seen yet; a turn starting meanwhile is theirs. */
    readonly unlanded: Set<string>;
    /** Owned turns still running. */
    readonly running: Set<string>;
    ended: number;
    /** Steer POSTs not answered yet; the prompt cannot end while any is out. */
    inflight: number;
    outcome: string | undefined;
    error: string | undefined;
    usage: acp.Usage | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
    resolve(response: acp.PromptResponse): void;
    reject(error: Error): void;
}

interface Session {
    readonly id: string;
    readonly runtime: Runtime;
    readonly router: ReturnType<typeof kapFrameRouter>;
    model: string | undefined;
    thinking: string | undefined;
    mode: Mode;
    prompt: Prompt | undefined;
    /** The latest running shell task of the main agent, backgrounded when a steer arrives. */
    task: string | undefined;
    /** Resolves the wait for the `turns` snapshot that answers the subscribe. */
    snapshotSeen(): void;
}

/**
 * Unmodified Kimi Code, driven through `kimi web --json`, the Kimi Agent Protocol server its own
 * apps use. One connection runs one `kimi web`, started at the first session in a temp
 * `KIMI_CODE_HOME` overlay whose `mcp.json` holds only this connection's Happy MCP bridge.
 * Kimi's turns take input mid-turn (`/steer`), so steering joins the running turn.
 */
export function kimiCodeServerConnect(launch: AcpAgentLaunch): AcpConnect {
    return async (cwd, client) => {
        const driver = new KimiCodeServer(launch, cwd, client);
        return {
            conn: driver,
            init: {
                protocolVersion: 1,
                agentCapabilities: {
                    loadSession: false,
                    sessionCapabilities: { resume: {} },
                    mcpCapabilities: { http: true, sse: false },
                    promptCapabilities: { image: true },
                },
            } as acp.InitializeResponse,
            exited: driver.exited,
            stderr: () => driver.current?.server.stderr() ?? "",
            processGroups: () => driver.current?.server.processGroups() ?? [],
            terminate: (groups) => driver.terminate(groups),
        } satisfies AcpConnection;
    };
}

class KimiCodeServer implements AcpAgentConnection {
    readonly #launch: AcpAgentLaunch;
    readonly #cwd: string;
    readonly #client: acp.Client;
    readonly #sessions = new Map<string, Session>();
    #runtime: Promise<Runtime> | undefined;
    #runtimeKey: string | undefined;
    #terminated = false;
    #settle!: (error: Error) => void;
    current: Runtime | undefined;
    readonly exited = new Promise<Error>((resolve) => (this.#settle = resolve));

    constructor(launch: AcpAgentLaunch, cwd: string, client: acp.Client) {
        this.#launch = launch;
        this.#cwd = cwd;
        this.#client = client;
    }

    async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
        const runtime = await this.#runtimeFor(params.mcpServers);
        const created = await kap<{ id: string }>(runtime, "POST", "/api/v1/sessions", {
            cwd: params.cwd,
            agent_config: MODES.default,
        });
        const session = await this.#open(runtime, created.id);
        return { sessionId: created.id, configOptions: this.#options(session) };
    }

    async resumeSession(params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse> {
        const runtime = await this.#runtimeFor(params.mcpServers ?? []);
        // A profile write takes the session's lock before anything subscribes (first touch claims
        // it), so a session open in another Kimi Code window fails here and is never touched. KAP
        // has no read of agent_config, but an empty one changes nothing (every field is optional)
        // and the reply carries the agent's current settings, so the user's mode stays as it was.
        const claimed = await kap<{ agent?: Json }>(
            runtime,
            "POST",
            `/api/v1/sessions/${params.sessionId}/profile`,
            { agent_config: {} },
        );
        const session = await this.#open(runtime, params.sessionId);
        if (claimed?.agent !== undefined) applyAgentState(session, claimed.agent);
        return { configOptions: this.#options(session) };
    }

    async loadSession(): Promise<acp.LoadSessionResponse> {
        throw new Error("Kimi Code sessions are resumed, not loaded.");
    }

    async setSessionConfigOption(
        params: acp.SetSessionConfigOptionRequest,
    ): Promise<acp.SetSessionConfigOptionResponse> {
        const session = this.#session(params.sessionId);
        const value = String(params.value);
        const profile = (agent_config: object) =>
            kap(session.runtime, "POST", `/api/v1/sessions/${session.id}/profile`, {
                agent_config,
            });
        if (params.configId === "model") {
            await profile({ model: value });
            session.model = value;
            // Ruling 2 again: an effort the new model lacks falls back to its default.
            const model = modelOf(session);
            if (
                session.thinking !== undefined &&
                model?.efforts.includes(session.thinking) !== true
            ) {
                session.thinking = model?.defaultEffort;
            }
        } else if (params.configId === "thinking") {
            // An effort the current model does not support is dropped, not sent.
            if (modelOf(session)?.efforts.includes(value) === true) {
                await profile({ thinking: value });
                session.thinking = value;
            }
        } else if (params.configId === "mode" && isMode(value)) {
            await profile(MODES[value]);
            session.mode = value;
        }
        return { configOptions: this.#options(session) };
    }

    async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
        const session = this.#session(params.sessionId);
        if (session.prompt !== undefined) throw new Error("A Kimi Code prompt is already running.");
        const promptId = `happy-${randomUUID()}`;
        let prompt!: Prompt;
        const done = new Promise<acp.PromptResponse>((resolve, reject) => {
            prompt = {
                id: promptId,
                landed: false,
                ids: new Set([promptId]),
                unlanded: new Set(),
                running: new Set(),
                ended: 0,
                inflight: 0,
                outcome: undefined,
                error: undefined,
                usage: undefined,
                timer: undefined,
                resolve,
                reject,
            };
        });
        done.catch(() => undefined);
        session.prompt = prompt;
        // A failed update from an idle or autonomous turn belongs to no prompt.
        session.router.reset();
        try {
            const submitted = await kap<Json>(
                session.runtime,
                "POST",
                `/api/v1/sessions/${session.id}/prompts`,
                { prompt_id: promptId, content: kapContent(params.prompt) },
            );
            refused(submitted, "prompt");
        } catch (error) {
            if (session.prompt === prompt) session.prompt = undefined;
            throw error;
        }
        return await done;
    }

    async steer(params: {
        readonly sessionId: string;
        readonly prompt: acp.ContentBlock[];
    }): Promise<boolean> {
        const session = this.#sessions.get(params.sessionId);
        const prompt = session?.prompt;
        if (session === undefined || prompt === undefined) return false;
        const steerId = `happy-steer-${randomUUID()}`;
        const content = kapContent(params.prompt);
        const path = `/api/v1/sessions/${session.id}`;
        prompt.ids.add(steerId);
        prompt.unlanded.add(steerId);
        prompt.inflight++;
        clearTimeout(prompt.timer);
        // /steer waits for the running tool; backgrounding it lets the steer land at once and
        // keeps the command running. Without a task, or if this fails, the steer still goes.
        if (session.task !== undefined) {
            void session.runtime.server.socket
                .command("task.background", {
                    session_id: session.id,
                    agent_id: "main",
                    task_id: session.task,
                })
                .catch(() => undefined);
        }
        // KAP has no "no turn to steer into" error: with no turn running, /steer queues the
        // message and starts a turn, which the unlanded id claims. /steer blocks until the next
        // safe point (a sub-agent, a long tool, an approval), so it gets no timeout. A refusal
        // from Kimi fails the prompt, as steer already said true; a lost request (Kimi may still
        // deliver it) leaves the outcome to the turn frames, and a dead Kimi fails the prompt anyway.
        void kap<Json>(
            session.runtime,
            "POST",
            `${path}/steer`,
            { prompt_id: steerId, content },
            null,
        )
            .then((reply) => refused(reply, "steer"))
            .catch((error: unknown) => {
                prompt.unlanded.delete(steerId);
                if (error instanceof KapError) this.#fail(session, prompt, error);
            })
            .finally(() => {
                prompt.inflight--;
                this.#schedule(session, prompt);
            });
        return true;
    }

    async cancel(params: acp.CancelNotification): Promise<void> {
        const session = this.#sessions.get(params.sessionId);
        // Posted even with no prompt open, so Stop also ends a turn Kimi started on its own.
        if (session === undefined) return;
        await kap(session.runtime, "POST", `/api/v1/sessions/${session.id}:cancel`, {
            agent_id: "main",
            include_background: true,
        }).catch(() => undefined);
        const prompt = session.prompt;
        if (prompt === undefined) return;
        session.prompt = undefined;
        clearTimeout(prompt.timer);
        prompt.resolve({ stopReason: "cancelled" });
    }

    terminate(groups?: readonly number[]): void {
        this.#terminated = true;
        const runtime = this.#runtime;
        void (async () => {
            const current = await runtime?.catch(() => undefined);
            if (current === undefined) return this.#settle(new Error("Kimi Code was stopped."));
            await this.#stop(current, true, groups).catch(() => undefined);
            this.#settle(await current.server.exited);
        })();
    }

    /** The running `kimi web` for these MCP servers, restarting it when they changed. */
    async #runtimeFor(servers: readonly acp.McpServer[]): Promise<Runtime> {
        if (this.#terminated) throw new Error("Kimi Code was stopped.");
        const key = JSON.stringify(servers);
        if (this.#runtime === undefined || this.#runtimeKey !== key) {
            const previous = this.#runtime;
            this.#runtimeKey = key;
            const starting = (async () => {
                const old = await previous?.catch(() => undefined);
                if (old !== undefined) {
                    await this.#stop(old, false).catch(() => undefined);
                    // Kimi frees a session lock only once its holder is dead, so a resume on the
                    // new process must not race the old one. The tree is SIGKILLed after 3 s.
                    await old.server.exited;
                }
                return await this.#start(servers);
            })();
            this.#runtime = starting;
            starting.catch(() => {
                if (this.#runtime === starting) this.#runtime = undefined;
            });
        }
        return await this.#runtime;
    }

    async #start(servers: readonly acp.McpServer[]): Promise<Runtime> {
        const env = this.#launch.env ?? {};
        const overlay = await createKimiHomeOverlay(
            kimiRealHome({ ...process.env, ...env }),
            servers,
        );
        let server: KapServer;
        try {
            server = await startKapServer(
                {
                    command: this.#launch.command,
                    env: { ...env, KIMI_CODE_NO_AUTO_UPDATE: "1", KIMI_CODE_HOME: overlay.home },
                },
                this.#cwd,
            );
        } catch (error) {
            await overlay.remove();
            throw error;
        }
        const runtime: Runtime = { server, overlay, models: [], stopped: false };
        void server.exited.then((error) => this.#exitedRuntime(runtime, error));
        try {
            const meta = await server.rest<Json>("GET", "/api/v1/meta");
            const version = String(meta["kimi_agent_protocol_version"] ?? "unknown");
            if (version.split(".")[0] !== "1") {
                throw new Error(`KAP ${version} is not supported; this driver speaks KAP 1.`);
            }
            const models = await server
                .rest<{ items: Json[] }>("GET", "/api/v1/models")
                .catch(() => ({ items: [] }));
            runtime.models = models.items.map((m) => ({
                id: `${m["provider"]}/${m["model"]}`,
                name: m["display_name"] ?? m["model"],
                efforts: m["support_efforts"] ?? [],
                defaultEffort: m["default_effort"],
                contextWindow: m["max_context_size"],
            }));
        } catch (error) {
            await this.#stop(runtime, false).catch(() => undefined);
            throw error;
        }
        server.socket.onFrame((frame) => {
            for (const session of this.#sessions.values()) {
                if (session.runtime === runtime) this.#frame(session, frame);
            }
        });
        // Frames are missed while the socket is down, and it may never come back.
        server.socket.onDropped(() => {
            for (const session of this.#sessions.values()) {
                if (session.runtime === runtime && session.prompt !== undefined) {
                    this.#lost(session, session.prompt);
                }
            }
        });
        this.current = runtime;
        return runtime;
    }

    /** Stops a runtime; the overlay goes even when stopping fails, as its `mcp.json` holds a token. */
    async #stop(runtime: Runtime, wait: boolean, groups?: readonly number[]): Promise<void> {
        runtime.stopped = true;
        try {
            const sessions = [...this.#sessions.values()].filter((s) => s.runtime === runtime);
            if (wait && sessions.length > 0) {
                // Let running turns settle so their history persists, but no longer than 2 s.
                await Promise.race([
                    Promise.all(
                        sessions.map((s) =>
                            runtime.server
                                .rest("POST", `/api/v1/sessions/${s.id}:wait`, {
                                    timeout_ms: STOP_WAIT_MS,
                                })
                                .catch(() => undefined),
                        ),
                    ),
                    new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS).unref()),
                ]);
            }
            runtime.server.terminate(groups);
        } finally {
            await runtime.overlay.remove();
        }
    }

    #exitedRuntime(runtime: Runtime, error: Error): void {
        for (const session of this.#sessions.values()) {
            if (session.runtime !== runtime) continue;
            this.#sessions.delete(session.id);
            const prompt = session.prompt;
            session.prompt = undefined;
            clearTimeout(prompt?.timer);
            prompt?.reject(error);
        }
        if (this.current === runtime) this.current = undefined;
        // Kimi stopping on its own ends the connection; one Happy replaced or stopped does not.
        void runtime.overlay
            .remove()
            .catch(() => undefined)
            .then(() => {
                if (!runtime.stopped) this.#settle(error);
            });
    }

    async #open(runtime: Runtime, id: string): Promise<Session> {
        let snapshotSeen!: () => void;
        const snapshot = new Promise<void>((resolve) => (snapshotSeen = resolve));
        const session: Session = {
            id,
            runtime,
            router: kapFrameRouter(id, this.#client, (interactionId, body) =>
                kap<void>(
                    runtime,
                    "POST",
                    `/api/v1/sessions/${id}/interactions/${interactionId}`,
                    body,
                ).catch((error: unknown) => {
                    // Answered in Kimi's own UI first: the interaction is settled either way.
                    if (error instanceof KapError && error.code === INTERACTION_ENDED) return;
                    throw error;
                }),
            ),
            model: undefined,
            thinking: undefined,
            mode: "default",
            prompt: undefined,
            task: undefined,
            snapshotSeen,
        };
        // One connection serves one session at a time: AcpSession replaces it on a cwd change, so
        // the old one is let go instead of staying subscribed until the connection ends.
        for (const old of this.#sessions.values()) {
            if (old.id === id) continue;
            this.#sessions.delete(old.id);
            if (old.prompt !== undefined) {
                this.#fail(old, old.prompt, new Error("The Kimi Code session was replaced."));
            }
            void old.runtime.server.socket
                .command("unsubscribe", { session_id: old.id })
                .catch(() => undefined);
        }
        this.#sessions.set(id, session);
        try {
            await runtime.server.socket.command("subscribe", { session_id: id });
        } catch (error) {
            this.#sessions.delete(id);
            throw error;
        }
        // The snapshot carries the session's `agent` frame: its model, thinking and mode.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            snapshot,
            new Promise((resolve) => (timer = setTimeout(resolve, SNAPSHOT_TIMEOUT_MS))),
        ]);
        clearTimeout(timer);
        return session;
    }

    #session(id: string): Session {
        const session = this.#sessions.get(id);
        if (session === undefined) throw new Error(`No Kimi Code session ${id} is open here.`);
        return session;
    }

    /** The frames the router leaves to the driver: turns, tasks, the agent's settings, snapshots. */
    #frame(session: Session, frame: KapFrame): void {
        session.router.route(frame);
        const f = frame as Json;
        if (frame.session_id !== session.id) return;
        if (f["agent_id"] !== undefined && f["agent_id"] !== "main") return;
        const prompt = session.prompt;
        switch (frame.type) {
            case "agent":
                return applyAgentState(session, f);
            case "task":
                if (f["kind"] !== "shell") return;
                if (f["status"] === "running" && f["detached"] !== true)
                    session.task = f["task_id"];
                else if (session.task === f["task_id"]) session.task = undefined;
                return;
            case "turns":
            case "turns.failed":
                return session.snapshotSeen();
            case "item.started":
            case "item.ended": {
                const item = f["item"] as Json | undefined;
                if (prompt === undefined || item?.["type"] !== "user_message") return;
                const ids = (item["prompt_ids"] ?? []) as string[];
                if (!ids.some((id) => prompt.ids.has(id))) return;
                for (const id of ids) prompt.unlanded.delete(id);
                if (ids.includes(prompt.id)) prompt.landed = true;
                // The turn this message opens is the prompt's, even if it started unclaimed.
                if (typeof f["turn_id"] === "string") prompt.running.add(f["turn_id"]);
                return this.#schedule(session, prompt);
            }
            case "turn.started":
                // A turn starting while a steer is still out is its continuation; any other
                // turn is Kimi's own (a background task woke it) until a message of ours claims it.
                if (prompt !== undefined && (prompt.unlanded.size > 0 || prompt.inflight > 0)) {
                    prompt.running.add(f["turn"]?.["turn_id"]);
                    this.#schedule(session, prompt);
                }
                return;
            case "turn.ended": {
                const turn = f["turn"] as Json;
                if (prompt === undefined || !prompt.running.delete(turn["turn_id"])) return;
                prompt.ended++;
                prompt.outcome = turn["outcome"];
                prompt.error = turn["error"]?.["message"];
                prompt.usage = addUsage(prompt.usage, turn["usage"]);
                return this.#schedule(session, prompt);
            }
            default:
                return;
        }
    }

    /**
     * Ends the prompt once its own message was seen, an owned turn ended, none is running, no
     * steer POST is out, and no continuation turn opened within the settle window. A steer that
     * landed in a turn Kimi started itself cannot end a prompt Kimi still holds queued.
     */
    #schedule(session: Session, prompt: Prompt): void {
        clearTimeout(prompt.timer);
        if (session.prompt !== prompt || !prompt.landed) return;
        if (prompt.ended === 0 || prompt.running.size > 0 || prompt.inflight > 0) return;
        // A steer Kimi accepted whose turn has not shown yet holds the prompt, but only so long.
        const wait = prompt.unlanded.size > 0 ? UNLANDED_MS : SETTLE_MS;
        prompt.timer = setTimeout(() => void this.#finish(session, prompt), wait);
    }

    async #finish(session: Session, prompt: Prompt): Promise<void> {
        if (session.prompt !== prompt) return;
        session.prompt = undefined;
        try {
            // Every update Kimi sent before the turn ended reaches the client first.
            await session.router.flush();
        } catch (error) {
            return prompt.reject(error instanceof Error ? error : new Error(String(error)));
        }
        if (prompt.outcome === "failed") {
            // A failed turn is an error, never an empty answer.
            return prompt.reject(new Error(prompt.error ?? "The Kimi Code turn failed."));
        }
        prompt.resolve({
            stopReason: prompt.outcome === "interrupted" ? "cancelled" : "end_turn",
            ...(prompt.usage === undefined ? {} : { usage: prompt.usage }),
        });
    }

    #fail(session: Session, prompt: Prompt, error: unknown): void {
        if (session.prompt !== prompt) return;
        session.prompt = undefined;
        clearTimeout(prompt.timer);
        prompt.reject(error instanceof Error ? error : new Error(String(error)));
    }

    /** The socket dropped mid-prompt, so turn frames may be lost: fail instead of hanging. */
    #lost(session: Session, prompt: Prompt): void {
        this.#fail(session, prompt, new Error("The connection to Kimi Code dropped mid-turn."));
        void kap(session.runtime, "POST", `/api/v1/sessions/${session.id}:cancel`, {
            agent_id: "main",
            include_background: true,
        }).catch(() => undefined);
    }

    #options(session: Session): acp.SessionConfigOption[] {
        const models = session.runtime.models;
        const model = modelOf(session);
        return [
            {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: session.model ?? models[0]?.id ?? "",
                options: models.map((m) => ({
                    value: m.id,
                    name: m.name,
                    _meta: {
                        efforts: m.efforts,
                        defaultEffort: m.defaultEffort,
                        contextWindow: m.contextWindow,
                    },
                })),
            },
            {
                id: "thinking",
                name: "Thinking",
                category: "thought_level",
                type: "select",
                currentValue: session.thinking ?? model?.defaultEffort ?? "",
                options: (model?.efforts ?? []).map((effort) => ({ value: effort, name: effort })),
            },
            {
                id: "mode",
                name: "Permissions",
                category: "mode",
                type: "select",
                currentValue: session.mode,
                options: Object.keys(MODES).map((mode) => ({ value: mode, name: mode })),
            },
        ] as acp.SessionConfigOption[];
    }
}

/** A session's settings from an `agent` frame or the agent state a profile write returns. */
function applyAgentState(session: Session, agent: Json): void {
    if (typeof agent["model"] === "string") session.model = agent["model"];
    if (typeof agent["thinking"] === "string") session.thinking = agent["thinking"];
    if (agent["plan_mode"] === true) session.mode = "plan";
    else if (agent["permission_mode"] === "manual") session.mode = "default";
    else if (isMode(String(agent["permission_mode"]))) session.mode = agent["permission_mode"];
}

function modelOf(session: Session): KimiModel | undefined {
    return session.runtime.models.find((m) => m.id === session.model);
}

/** A KAP REST call, with a session lock reported in plain words (never offering `:takeover`). */
async function kap<T = unknown>(
    runtime: Runtime,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs?: number | null,
): Promise<T> {
    try {
        return await runtime.server.rest<T>(method, path, body, timeoutMs);
    } catch (error) {
        if (error instanceof KapError && error.code === SESSION_LOCKED) {
            throw new KapError(
                SESSION_LOCKED,
                "This Kimi Code session is open in another Kimi Code window. Close it there to continue here.",
            );
        }
        throw error;
    }
}

/** A submission Kimi answered with code 0 but status "failed" did not go in. */
function refused(reply: Json | undefined, what: "prompt" | "steer"): void {
    if (reply?.["status"] === "failed") {
        throw new KapError(0, `Kimi Code could not take the ${what}.`);
    }
}

function addUsage(sum: acp.Usage | undefined, usage: Json | undefined): acp.Usage | undefined {
    if (usage === undefined) return sum;
    const read = usage["input_cache_read"] ?? 0;
    const write = usage["input_cache_creation"] ?? 0;
    const input = (usage["input_other"] ?? 0) + read + write;
    const output = usage["output"] ?? 0;
    return {
        inputTokens: (sum?.inputTokens ?? 0) + input,
        outputTokens: (sum?.outputTokens ?? 0) + output,
        cachedReadTokens: (sum?.cachedReadTokens ?? 0) + read,
        cachedWriteTokens: (sum?.cachedWriteTokens ?? 0) + write,
        totalTokens: (sum?.totalTokens ?? 0) + input + output,
    };
}

function kapContent(prompt: readonly acp.ContentBlock[]): unknown[] {
    return prompt.flatMap((block): unknown[] => {
        if (block.type === "text") return [{ type: "text", text: block.text }];
        if (block.type === "image") {
            return [
                {
                    type: "image",
                    source: { kind: "base64", media_type: block.mimeType, data: block.data },
                },
            ];
        }
        return [];
    });
}
