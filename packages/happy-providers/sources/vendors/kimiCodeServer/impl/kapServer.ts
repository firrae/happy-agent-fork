import { createInterface } from "node:readline";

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
}

export interface KapServer {
    rest<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T>;
    socket: KapSocket;
    exited: Promise<Error>;
    stderr(): string;
    processGroups(): number[];
    terminate(groups?: readonly number[]): void;
}

interface Ready {
    origin: string;
    ws_url: string;
    token: string;
    kimi_agent_protocol_version?: string;
}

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
            void exited.then((error) => reject(new Error(`${error.message} ${stderr()}`.trim())));
            const lines = createInterface({ input: child.stdout });
            lines.once("line", (line) => {
                clearTimeout(timer);
                try {
                    resolve(JSON.parse(line) as Ready);
                } catch {
                    reject(new Error("Kimi Code's first output line was not JSON."));
                }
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
    const rest = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
        const response = await fetch(ready.origin + path, {
            method,
            headers:
                body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(REST_TIMEOUT_MS),
        });
        const text = await response.text();
        let envelope: { code?: number; data?: T; message?: string; msg?: string };
        try {
            envelope = JSON.parse(text) as typeof envelope;
        } catch {
            throw new KapError(response.status, `${method} ${path}: HTTP ${response.status}`);
        }
        if (envelope.code !== 0 || !response.ok) {
            const code = envelope.code ?? response.status;
            throw new KapError(
                code,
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

    constructor(
        readonly url: string,
        readonly headers: Record<string, string>,
        readonly redact: (text: string) => string,
    ) {}

    onFrame(listener: (frame: KapFrame) => void): void {
        this.#listeners.push(listener);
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
        ws.addEventListener("message", (event) => this.#receive(String(event.data)));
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
        const request_id = `r${this.#nextId++}`;
        const response = new Promise<T>((resolve, reject) => {
            this.#pending.set(request_id, { resolve: resolve as (frame: unknown) => void, reject });
        });
        // Held from the send, so a subscribe lost to a reconnect is made again.
        const session = typeof fields.session_id === "string" ? fields.session_id : undefined;
        if (type === "subscribe" && session !== undefined) this.#sessions.add(session);
        if (type === "unsubscribe" && session !== undefined) this.#sessions.delete(session);
        this.#ws!.send(JSON.stringify({ ...fields, type, request_id }));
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
            frame = JSON.parse(raw) as KapFrame;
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
        void this.#reopen();
    }

    async #reopen(): Promise<void> {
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
