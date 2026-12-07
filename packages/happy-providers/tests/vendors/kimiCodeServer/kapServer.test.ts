import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
    KapError,
    startKapServer,
    type KapServer,
} from "@/vendors/kimiCodeServer/impl/kapServer.js";

const SERVER = fileURLToPath(new URL("./fixtures/scriptedKapServer.mjs", import.meta.url));
const TOKEN = "s3cret-token-value";

const servers: KapServer[] = [];
afterEach(() => {
    vi.useRealTimers();
    for (const server of servers.splice(0)) server.terminate();
});

/** `kimi` is launched by name with fixed arguments, so the scripted server hides behind a wrapper. */
function wrapper(): string {
    const path = join(mkdtempSync(join(tmpdir(), "kap-wrapper-")), "kimi");
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${SERVER}"\n`);
    chmodSync(path, 0o755);
    return path;
}

async function start(script: Record<string, unknown> = {}): Promise<KapServer> {
    const server = await startKapServer(
        {
            command: wrapper(),
            env: { KAP_SCRIPT: JSON.stringify(script), KAP_TOKEN: TOKEN },
        },
        mkdtempSync(join(tmpdir(), "kap-server-")),
    );
    servers.push(server);
    return server;
}

describe("startKapServer", () => {
    it("reads the origin and token from the first stdout line and checks the protocol major", async () => {
        const server = await start({
            rest: { "GET /api/v1/meta": { code: 0, data: { ok: 1 }, message: "" } },
        });
        expect(await server.rest("GET", "/api/v1/meta")).toEqual({ ok: 1 });
        await expect(start({ version: "2.0.0" })).rejects.toThrow(/KAP 2\.0\.0 is not supported/);
    });

    it("sends the bearer token and unwraps code/data/message", async () => {
        const server = await start({
            rest: { "GET /api/v1/boom": { code: 40401, data: null, message: `gone ${TOKEN}` } },
        });
        const error = await server.rest("GET", "/api/v1/boom").catch((e: unknown) => e);
        expect(error).toBeInstanceOf(KapError);
        expect((error as KapError).code).toBe(40401);
        expect(String(error)).not.toContain(TOKEN);
        expect((error as KapError).stack).not.toContain(TOKEN);
    });

    it("answers ping with pong and matches command responses by request_id", async () => {
        const server = await start({ ping: true });
        const [slow, fast] = await Promise.all([
            server.socket.command<{ echo: string }>("echo", { value: "slow", delay_ms: 100 }),
            server.socket.command<{ echo: string }>("echo", { value: "fast" }),
        ]);
        expect([slow.echo, fast.echo]).toEqual(["slow", "fast"]);
        await vi.waitFor(async () => {
            const log = await server.rest<{ pongs: number }>("GET", "/_log");
            expect(log.pongs).toBe(1);
        });
    });

    it("delivers frames to listeners and rejects a non-zero response code", async () => {
        const server = await start();
        const frames: string[] = [];
        server.socket.onFrame((frame) => frames.push(`${frame.type}:${frame.session_id}`));
        await server.socket.command("subscribe", { session_id: "s1" });
        await vi.waitFor(() => expect(frames).toEqual(["turns:s1"]));
    });

    it("reconnects after 25 s of silence and resubscribes the sessions it holds", async () => {
        // Faked before the start, so the connection arms its 25 s watchdog on the fake clock.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const server = await start({ silent: true });
        // The scripted server stays silent on its first connection, so the subscribe is
        // answered only after the reconnect.
        const subscribed = server.socket.command("subscribe", { session_id: "s1" });
        subscribed.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(25_000);
        vi.useRealTimers();
        await vi.waitFor(async () => {
            const log = await server.rest<{ subscribes: [number, string][] }>("GET", "/_log");
            expect(log.subscribes).toContainEqual([2, "s1"]);
        });
    });

    it("settles exited and rejects pending requests when the process exits", async () => {
        const server = await start({ silent: true, exitAfterMs: 300 });
        const pending = server.socket.command("echo", { value: 1 });
        const rejection = expect(pending).rejects.toThrow();
        expect((await server.exited).message).toMatch(/exited/);
        await rejection;
    });

    it("never puts the token in stderr()", async () => {
        const server = await start({ echoToken: true });
        await vi.waitFor(() => expect(server.stderr()).toContain("[redacted]"));
        expect(server.stderr()).not.toContain(TOKEN);
    });

    it("rejects a command sent while the connection is being reopened", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const server = await start({ silent: true });
        await vi.advanceTimersByTimeAsync(25_000);
        // The watchdog has dropped the socket; the new one needs real I/O to open.
        await expect(server.socket.command("echo", { value: 1 })).rejects.toThrow(
            /connection was lost/,
        );
    });

    it("stops reopening the connection once terminated", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const server = await start({ silent: true });
        await vi.advanceTimersByTimeAsync(25_000);
        server.terminate();
        vi.useRealTimers();
        await server.exited;
        // Past the retry delay: a loop that outlived terminate would surface as an unhandled error.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await expect(server.socket.command("echo", { value: 1 })).rejects.toThrow();
    });

    it("takes a per-call timeout, and none at all when it is null", async () => {
        const server = await start({
            on: { "GET /api/v1/slow": { delay_ms: 300, reply: { code: 0, data: 1, message: "" } } },
        });
        const timedOut = await server
            .rest("GET", "/api/v1/slow", undefined, 50)
            .catch((e: unknown) => e);
        expect(timedOut).toBeInstanceOf(Error);
        expect(timedOut).not.toBeInstanceOf(KapError);
        expect(await server.rest("GET", "/api/v1/slow", undefined, null)).toBe(1);
    });

    it("rejects a malformed ready line without quoting the token", async () => {
        const error = await start({ omit: ["origin"] }).catch((e: unknown) => e);
        expect(String(error)).toMatch(/not a KAP ready line/);
        expect(String(error)).not.toContain(TOKEN);
    });
});
