import type * as acp from "@agentclientprotocol/sdk";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    createKimiHomeOverlay,
    kimiRealHome,
} from "@/vendors/kimiCodeServer/impl/kimiHomeOverlay.js";

const dirs: string[] = [];
afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function realHome(): string {
    const home = mkdtempSync(join(tmpdir(), "kimi-real-"));
    dirs.push(home);
    for (const d of ["credentials", "sessions", "locks", "logs", "cache", "server-x"]) {
        mkdirSync(join(home, d));
        writeFileSync(join(home, d, "f"), "x");
    }
    for (const f of ["config.toml", "projects.json", ".projects-write-lock", "mcp.json"]) {
        writeFileSync(join(home, f), "real");
    }
    return home;
}

const bridge: acp.McpServer = {
    type: "http",
    name: "happy",
    url: "http://127.0.0.1:1/mcp",
    headers: [{ name: "Authorization", value: "Bearer tok" }],
};
const stdio = { name: "other", command: "x", args: [], env: [] } as acp.McpServer;

const isLink = (p: string) => lstatSync(p).isSymbolicLink();

describe("kimiHomeOverlay", () => {
    it("links every real-home entry except the denylist and pre-creates the lazy dirs", async () => {
        const real = realHome();
        const overlay = await createKimiHomeOverlay(real, [bridge]);
        for (const e of [
            "credentials",
            "sessions",
            "config.toml",
            "locks",
            "file-history",
            "user-history",
            "skills",
            "plugins",
        ]) {
            expect(isLink(join(overlay.home, e)), e).toBe(true);
        }
        for (const e of ["projects.json", ".projects-write-lock", "logs", "cache", "server-x"]) {
            expect(existsSync(join(overlay.home, e)), e).toBe(false);
        }
        expect(isLink(join(overlay.home, "mcp.json"))).toBe(false);
        expect(lstatSync(overlay.home).mode & 0o777).toBe(0o700);
        await overlay.remove();
        expect(existsSync(overlay.home)).toBe(false);
    });

    it("writes only the http bridge servers to a 0600 mcp.json with inline headers", async () => {
        const overlay = await createKimiHomeOverlay(realHome(), [bridge, stdio]);
        const file = join(overlay.home, "mcp.json");
        expect(lstatSync(file).mode & 0o777).toBe(0o600);
        const text = readFileSync(file, "utf8");
        expect(JSON.parse(text)).toEqual({
            mcpServers: { happy: { url: bridge.url, headers: { Authorization: "Bearer tok" } } },
        });
        expect(text).not.toContain("bearer_token_env_var");
        await overlay.remove();
    });

    it("fails closed when a shared entry is not a symlink", async () => {
        const real = realHome();
        // The hook runs between linking and the self-check, standing in for something replacing a link.
        const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("kimi-overlay-")));
        await expect(
            createKimiHomeOverlay(real, [bridge], { afterLink: rmReplace }),
        ).rejects.toThrow(/not a symlink/);
        const after = readdirSync(tmpdir()).filter(
            (n) => n.startsWith("kimi-overlay-") && !before.has(n),
        );
        expect(after).toEqual([]);
    });

    it("remove() deletes the overlay but never a link target", async () => {
        const real = realHome();
        const overlay = await createKimiHomeOverlay(real, [bridge]);
        await overlay.remove();
        for (const e of ["credentials/f", "sessions/f", "locks/f", "config.toml", "file-history"]) {
            expect(existsSync(join(real, e)), e).toBe(true);
        }
    });

    it("kimiRealHome honours KIMI_CODE_HOME", () => {
        expect(kimiRealHome({ KIMI_CODE_HOME: "/x" })).toBe("/x");
        expect(kimiRealHome({})).toMatch(/\.kimi-code$/);
    });
});

import { rmSync } from "node:fs";
function rmReplace(home: string): void {
    rmSync(join(home, "config.toml"));
    writeFileSync(join(home, "config.toml"), "regular");
}
