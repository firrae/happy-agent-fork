import { createInterface } from "node:readline";

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { WebSocket } from "undici";

import { spawnHidden } from "@/core/hiddenChildProcess.js";
import { processTreeGroups, terminateProcessTree } from "@/protocol/acp/impl/processTree.js";

/** The server prints its ready line within moments; this only bounds a hung start. */
const START_TIMEOUT_MS = 30_000;
/** KAP's heartbeat is every 10 s; a client that hears nothing for 25 s should reconnect. */
const SILENCE_MS = 25_000;
const RECONNECT_RETRY_MS = 1_000;
const REST_TIMEOUT_MS = 120_000;

export type KapFrame = { type: string; session_id?: string; [key: string]: unknown };

/** A KAP error reply. `code` is KAP's own; the message never carries the bearer token. */
export class KapError extends Error {
    constructor(
        readonly code: number,
        message: string,
    ) {
        super(message);
        this.name = "KapError";
    }
}

export interface KapSocket {
    /** Sends one WebSocket command and resolves with its response frame (matched by request_id). */
    command<T>(type: string, fields: Record<string, unknown>): Promise<T>;
    onFrame(listener: (frame: KapFrame) => void): void;
    /** Called each time the connection is lost (not on terminate); frames may be missed until it is back. */
    onDropped(listener: () => void): void;
}

export interface KapServer {
    /** `timeoutMs` null waits as long as Kimi takes, for calls such as /steer that block on purpose. */
    rest<T>(
        method: "GET" | "POST",
        path: string,
        body?: unknown,
        timeoutMs?: number | null,
    ): Promise<T>;
    socket: KapSocket;
    exited: Promise<Error>;
    stderr(): string;
    processGroups(): number[];
    terminate(groups?: readonly number[]): void;
}

const ReadySchema = Type.Object({
    origin: Type.String({ minLength: 1 }),
    ws_url: Type.String({ minLength: 1 }),
    token: Type.String({ minLength: 1 }),
    kimi_agent_protocol_version: Type.Optional(Type.String()),
});
type Ready = Static<typeof ReadySchema>;

const EnvelopeSchema = Type.Object({
    code: Type.Number(),
    data: Type.Optional(Type.Unknown()),
    message: Type.Optional(Type.String()),
    msg: Type.Optional(Type.String()),
});

const FrameSchema = Type.Object({ type: Type.String() });

/** Starts `kimi web --port 0 --json` and connects to it. The token stays inside this closure. */
export async function startKapServer(
    launch: { command: string; env: NodeJS.ProcessEnv },
    cwd: string,
): Promise<KapServer> {
    const child = spawnHidden(launch.command, ["web", "--port", "0", "--json"], {
        cwd,
        // A process group of its own, so stopping it reaches the commands it runs.
        detached: process.platform !== "win32",
        env: { ...process.env, ...launch.env },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let token: string | undefined;
    let rawStderr = "";
    // Redacted on read, so a token that arrives after earlier output is still hidden.
    const stderr = (): string =>
        token === undefined
            ? rawStderr.replaceAll(/\S{8,}/g, "[redacted]")
            : rawStderr.replaceAll(token, "[redacted]");
    child.stderr.on("data", (chunk: Buffer) => {
        rawStderr = (rawStderr + chunk.toString("utf8")).slice(-8000);
    });
    const redact = (text: string): string =>
        token === undefined ? text : text.replaceAll(token, "[redacted]");

    const closers = new Set<(error: Error) => void>();
    const exited = new Promise<Error>((resolve) => {
        const end = (error: Error): void => {
            for (const close of closers) close(error);
            resolve(error);
        };
        child.once("error", (e) =>
            end(new Error(redact(`Kimi Code failed to start: ${e.message}`))),
        );
        child.once("exit", (code, signal) =>
            end(new Error(`Kimi Code exited (${signal ?? `code ${code ?? "unknown"}`}).`)),
        );
    });
    const terminate = (groups?: readonly number[]): void => {
        for (const close of closers) close(new Error("Kimi Code was stopped."));
        terminateProcessTree(child, groups);
    };

    let ready: Ready;
    try {
        ready = await new Promise<Ready>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error("Kimi Code did not report a server.")),
                START_TIMEOUT_MS,
            );
            const lines = createInterface({ input: child.stdout });
            void exited.then((error) => {
                clearTimeout(timer);
                lines.close();
                reject(new Error(`${error.message} ${stderr()}`.trim()));
            });
            lines.once("line", (line) => {
                clearTimeout(timer);
                // The line carries the token, so no error below quotes it.
                let parsed: unknown;
                try {
                    parsed = JSON.parse(line);
                } catch {
                    return reject(new Error("Kimi Code's first output line was not JSON."));
                }
                if (!Value.Check(ReadySchema, parsed)) {
                    return reject(
                        new Error("Kimi Code's first output line was not a KAP ready line."),
                    );
                }
                resolve(parsed);
            });
        });
    } catch (error) {
        terminate();
        throw error;
    }
    token = ready.token;
    const version = ready.kimi_agent_protocol_version ?? "unknown";
    if (version.split(".")[0] !== "1") {
        terminate();
        throw new Error(`KAP ${version} is not supported; this driver speaks KAP 1.`);
    }

    const headers = { Authorization: `Bearer ${ready.token}` };
    const rest = async <T>(
        method: "GET" | "POST",
        path: string,
        body?: unknown,
        timeoutMs: number | null = REST_TIMEOUT_MS,
    ): Promise<T> => {
        const response = await fetch(ready.origin + path, {
            method,
            headers:
                body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            ...(timeoutMs === null ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
        });
        const text = await response.text();
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = undefined;
        }
        if (!Value.Check(EnvelopeSchema, parsed)) {
            throw new KapError(response.status, `${method} ${path}: HTTP ${response.status}`);
        }
        const envelope = parsed;
        if (envelope.code !== 0 || !response.ok) {
            throw new KapError(
                envelope.code,
                redact(
                    `${method} ${path}: ${envelope.message ?? envelope.msg ?? `HTTP ${response.status}`}`,
                ),
            );
        }
        return envelope.data as T;
    };

    const socket = new Socket(ready.ws_url, headers, redact);
    closers.add((error) => socket.close(error));
    try {
        await socket.connect();
    } catch (error) {
        terminate();
        throw error;
    }

    return {
        rest,
        socket,
        exited,
        stderr,
        processGroups: () => processTreeGroups(child.pid),
        terminate,
    };
}

class Socket implements KapSocket {
    readonly #listeners: ((frame: KapFrame) => void)[] = [];
    readonly #dropListeners: (() => void)[] = [];
    readonly #pending = new Map<
        string,
        { resolve(frame: unknown): void; reject(error: Error): void }
    >();
    /** Sessions subscribed, so a reconnect can subscribe them again. */
    readonly #sessions = new Set<string>();
    #ws: WebSocket | undefined;
    #watchdog: ReturnType<typeof setTimeout> | undefined;
    #nextId = 1;
    #closed: Error | undefined;
    /** One reopen loop at a time; a drop while it runs is retried by that loop. */
    #reopening = false;

    constructor(
        readonly url: string,
        readonly headers: Record<string, string>,
        readonly redact: (text: string) => string,
    ) {}

    onFrame(listener: (frame: KapFrame) => void): void {
        this.#listeners.push(listener);
    }

    onDropped(listener: () => void): void {
        this.#dropListeners.push(listener);
    }

    async connect(): Promise<void> {
        const ws = new WebSocket(this.url, { headers: this.headers });
        await new Promise<void>((resolve, reject) => {
            ws.addEventListener("open", () => resolve(), { once: true });
            ws.addEventListener(
                "error",
                () => reject(new Error("Could not connect to the Kimi Code WebSocket.")),
                {
                    once: true,
                },
            );
        });
        this.#ws = ws;
        this.#arm();
        // A socket that is no longer #ws is being dropped; whatever it still delivers is stale.
        ws.addEventListener("message", (event) => {
            if (this.#ws === ws) this.#receive(String(event.data));
        });
        ws.addEventListener("close", () => {
            if (this.#ws === ws) this.#reconnect();
        });
    }

    close(error: Error): void {
        this.#closed = error;
        clearTimeout(this.#watchdog);
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
        this.#ws?.close();
    }

    command<T>(type: string, fields: Record<string, unknown>): Promise<T> {
        if (this.#closed !== undefined) return Promise.reject(this.#closed);
        const ws = this.#ws;
        if (ws === undefined || ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error("The Kimi Code connection was lost."));
        }
        const request_id = `r${this.#nextId++}`;
        const response = new Promise<T>((resolve, reject) => {
            this.#pending.set(request_id, { resolve: resolve as (frame: unknown) => void, reject });
        });
        // Held from the send, so a subscribe lost to a reconnect is made again.
        const session = typeof fields.session_id === "string" ? fields.session_id : undefined;
        if (type === "subscribe" && session !== undefined) this.#sessions.add(session);
        if (type === "unsubscribe" && session !== undefined) this.#sessions.delete(session);
        ws.send(JSON.stringify({ ...fields, type, request_id }));
        return response.catch((error: unknown) => {
            if (type === "subscribe" && error instanceof KapError && session !== undefined)
                this.#sessions.delete(session);
            throw error;
        });
    }

    #arm(): void {
        clearTimeout(this.#watchdog);
        this.#watchdog = setTimeout(() => this.#reconnect(), SILENCE_MS);
    }

    #receive(raw: string): void {
        this.#arm();
        let frame: KapFrame;
        try {
            const parsed: unknown = JSON.parse(raw);
            if (!Value.Check(FrameSchema, parsed)) return;
            frame = parsed as KapFrame;
        } catch {
            return;
        }
        if (frame.type === "ping") {
            this.#ws?.send(JSON.stringify({ type: "pong" }));
        } else if (frame.type === "response" && typeof frame.request_id === "string") {
            const pending = this.#pending.get(frame.request_id);
            this.#pending.delete(frame.request_id);
            if (frame.code === 0) pending?.resolve(frame);
            else {
                const message = String(frame.msg ?? frame.message ?? "request failed");
                pending?.reject(new KapError(Number(frame.code), this.redact(message)));
            }
        } else {
            for (const listener of this.#listeners) listener(frame);
        }
    }

    /** Drops the connection (failing what was in flight), opens another and subscribes again. */
    #reconnect(): void {
        if (this.#closed !== undefined) return;
        clearTimeout(this.#watchdog);
        const old = this.#ws;
        this.#ws = undefined;
        old?.close();
        for (const pending of this.#pending.values())
            pending.reject(new Error("The Kimi Code connection was lost."));
        this.#pending.clear();
        for (const listener of this.#dropListeners) listener();
        if (!this.#reopening) void this.#reopen();
    }

    async #reopen(): Promise<void> {
        this.#reopening = true;
        try {
            await this.#reopenLoop();
        } finally {
            this.#reopening = false;
        }
    }

    async #reopenLoop(): Promise<void> {
        while (this.#closed === undefined) {
            try {
                await this.connect();
                const sessions = [...this.#sessions];
                await Promise.all(
                    sessions.map((session_id) => this.command("subscribe", { session_id })),
                );
                return;
            } catch {
                this.#ws?.close();
                this.#ws = undefined;
                await new Promise((resolve) => setTimeout(resolve, RECONNECT_RETRY_MS));
            }
        }
    }
}
