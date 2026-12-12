import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { testConfigRootedAt } from "../support/configModule.js";

const roots: string[] = [];
afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A configured Kimi Code account whose Kimi folder holds one credential, or none. */
async function kimiAccount(signedIn: boolean): Promise<{
    readonly config: Awaited<ReturnType<typeof testConfigRootedAt>>;
    readonly signIn: () => Promise<void>;
}> {
    const base = await mkdtemp(join(tmpdir(), "kimi-account-"));
    roots.push(base);
    const kimi = join(base, "kimi-home");
    await mkdir(join(kimi, "credentials"), { recursive: true });
    await writeFile(
        join(kimi, "config.toml"),
        [
            '[providers."managed:kimi-code"]',
            'base_url = "https://kimi.example/coding/v1"',
            '[providers."managed:kimi-code".oauth]',
            'oauth_host = "https://auth.kimi.example"',
        ].join("\n"),
    );
    const signIn = async () =>
        await writeFile(
            join(kimi, "credentials", "a.json"),
            JSON.stringify({ access_token: "access", refresh_token: "refresh" }),
        );
    if (signedIn) await signIn();
    const config = await testConfigRootedAt(
        base,
        ["[harnesses.kimi_code]", `env = { KIMI_CODE_HOME = ${JSON.stringify(kimi)} }`].join("\n"),
    );
    return { config, signIn };
}

const USAGES = {
    usages: {
        limit_5h: { used_ratio: 0.25, reset_time: "2026-12-11T22:00:00Z" },
        limit_7d: { used_ratio: 0.5, reset_time: "2026-12-14T00:00:00Z" },
    },
};

describe("Kimi Code account usage", () => {
    it("is an account with a usage source, read through the daemon's own usage path", async () => {
        const { config } = await kimiAccount(true);
        const fetched = vi.fn(async () => Response.json(USAGES));
        vi.stubGlobal("fetch", fetched);
        expect(config.hasProviderUsageSource("kimi_code")).toBe(true);
        const usage = await config.readProviderUsage(createRootContext(), "kimi_code");
        expect(usage).toMatchObject({
            providerId: "kimi_code",
            vendor: "kimi",
            exhausted: false,
            windows: {
                fiveHour: { usedPercent: 25 },
                weekly: { usedPercent: 50 },
                monthly: null,
            },
        });
    });

    it("reports a missing sign-in as signed out, and a returning one as signed in again", async () => {
        const { config, signIn } = await kimiAccount(false);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json(USAGES)),
        );
        const ctx = createRootContext();
        expect(await config.readProviderUsage(ctx, "kimi_code")).toBeNull();
        expect(await config.probeLocalProviderCredentials("kimi_code")).toBe("missing");
        await signIn();
        expect(await config.readProviderUsage(ctx, "kimi_code")).not.toBeNull();
        expect(await config.probeLocalProviderCredentials("kimi_code")).toBe("available");
    });

    it("shows agents one cached reading for five minutes, whatever Kimi answers meanwhile", async () => {
        const { config } = await kimiAccount(true);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json(USAGES)),
        );
        const first = await config.harnessUsage("kimi_code");
        expect(first?.map((row) => [row.window, row.remainingPercent])).toEqual([
            ["5-hour limit remaining", 75],
            ["Weekly limit remaining", 50],
        ]);
        // Within five minutes the cached reading is reused without another request.
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Promise.reject(new Error("offline"))),
        );
        expect(await config.harnessUsage("kimi_code")).toEqual(first);
    });
});
