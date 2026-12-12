import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { formatAgentOptionsUsage } from "../../sources/collaboration/impl/agentOptions.js";
import { readKimiUsage } from "../../sources/config/impl/kimiUsage.js";

const OLD_TOKEN = "old-token-sentinel-111";
const NEW_TOKEN = "new-token-sentinel-222";
const REFRESH_TOKEN = "refresh-token-sentinel-333";
const ROTATED_REFRESH_TOKEN = "rotated-refresh-sentinel-444";

const USAGES = {
    usages: {
        limit_5h: { used_ratio: 0.123, reset_time: "2026-12-11T22:00:00.123456Z" },
        limit_7d: { used_ratio: 1, reset_time: "2026-12-14T00:00:00Z" },
        limit_month_code: { used_ratio: null, reset_time: "2027-01-01T00:00:00Z" },
        limit_other: { used_ratio: 0.5, reset_time: "2026-12-12T00:00:00Z" },
    },
};

const homes: string[] = [];
afterEach(async () => {
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function kimiHome(token = OLD_TOKEN): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "kimi-usage-"));
    homes.push(home);
    await mkdir(join(home, "credentials"));
    await writeFile(
        join(home, "config.toml"),
        [
            '[providers."managed:kimi-code"]',
            'base_url = "https://kimi.example/coding/v1"',
            '[providers."managed:kimi-code".oauth]',
            'oauth_host = "https://auth.kimi.example"',
        ].join("\n"),
    );
    await writeCredential(home, token);
    return home;
}

function writeCredential(home: string, token: string): Promise<void> {
    return writeFile(
        join(home, "credentials", "account.json"),
        JSON.stringify({
            access_token: token,
            refresh_token: REFRESH_TOKEN,
            expires_at: 1,
            scope: "kimi-code",
        }),
    );
}

interface Call {
    readonly url: string;
    readonly authorization: string | null;
    readonly body: string | null;
}

/** A fake Kimi: `/usages` accepts only `accepts`; the token endpoint hands out NEW_TOKEN. */
function fakeKimi(accepts: string, calls: Call[], tokenStatus = 200): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({
            url,
            authorization: headers.get("authorization"),
            body: init?.body === undefined ? null : String(init.body),
        });
        if (url.endsWith("/api/oauth/token")) {
            return tokenStatus === 200
                ? Response.json({
                      access_token: NEW_TOKEN,
                      refresh_token: ROTATED_REFRESH_TOKEN,
                      expires_in: 900,
                  })
                : new Response("{}", { status: tokenStatus });
        }
        return headers.get("authorization") === `Bearer ${accepts}`
            ? Response.json(USAGES)
            : new Response("{}", { status: 401 });
    }) as typeof fetch;
}

describe("readKimiUsage", () => {
    it("maps the three windows, skipping null and unknown ones", async () => {
        const home = await kimiHome();
        const calls: Call[] = [];
        const windows = await readKimiUsage({
            environment: { KIMI_CODE_HOME: home },
            fetch: fakeKimi(OLD_TOKEN, calls),
        });
        expect(windows).toEqual([
            {
                scope: "",
                window: "5-hour limit remaining",
                remainingPercent: 87.7,
                resetsAt: "2026-12-11T22:00:00.123Z",
            },
            {
                scope: "",
                window: "Weekly limit remaining",
                remainingPercent: 0,
                resetsAt: "2026-12-14T00:00:00.000Z",
            },
        ]);
        expect(calls.map((call) => call.url)).toEqual(["https://kimi.example/coding/v1/usages"]);
    });

    it("uses a credential the Kimi CLI renewed meanwhile instead of refreshing", async () => {
        const home = await kimiHome();
        const calls: Call[] = [];
        const base = fakeKimi(NEW_TOKEN, calls);
        const fetchAndRenew: typeof fetch = async (input, init) => {
            // The CLI renews the file while the first request is in flight.
            if (calls.length === 0) await writeCredential(home, NEW_TOKEN);
            return base(input, init);
        };
        const windows = await readKimiUsage({
            environment: { KIMI_CODE_HOME: home },
            fetch: fetchAndRenew,
        });
        expect(windows).toHaveLength(2);
        expect(calls.map((call) => call.url.split("/").at(-1))).toEqual(["usages", "usages"]);
    });

    it("refreshes once after a 401 and retries once, writing the new tokens back atomically", async () => {
        const home = await kimiHome();
        const calls: Call[] = [];
        const windows = await readKimiUsage({
            environment: { KIMI_CODE_HOME: home },
            fetch: fakeKimi(NEW_TOKEN, calls),
        });
        expect(windows).toHaveLength(2);
        expect(calls.map((call) => call.url.split("/").at(-1))).toEqual([
            "usages",
            "token",
            "usages",
        ]);
        const form = new URLSearchParams(calls[1]?.body ?? "");
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe(REFRESH_TOKEN);
        const stored = JSON.parse(
            await readFile(join(home, "credentials", "account.json"), "utf8"),
        );
        expect(stored.access_token).toBe(NEW_TOKEN);
        expect(stored.refresh_token).toBe(ROTATED_REFRESH_TOKEN);
        expect(stored.scope).toBe("kimi-code");
        expect(await readdir(join(home, "credentials"))).toEqual(["account.json"]);
    });

    it("reports nothing when the refresh fails or the retry is rejected again", async () => {
        const refused = await kimiHome();
        const refusedCalls: Call[] = [];
        expect(
            await readKimiUsage({
                environment: { KIMI_CODE_HOME: refused },
                fetch: fakeKimi(NEW_TOKEN, refusedCalls, 401),
            }),
        ).toBeUndefined();
        expect(refusedCalls.map((call) => call.url.split("/").at(-1))).toEqual(["usages", "token"]);

        const rejected = await kimiHome();
        const rejectedCalls: Call[] = [];
        expect(
            await readKimiUsage({
                environment: { KIMI_CODE_HOME: rejected },
                fetch: fakeKimi("some-other-token", rejectedCalls),
            }),
        ).toBeUndefined();
        expect(rejectedCalls.map((call) => call.url.split("/").at(-1))).toEqual([
            "usages",
            "token",
            "usages",
        ]);
    });

    it("returns nothing, without throwing, for network errors, bad bodies and missing sign-in", async () => {
        const home = await kimiHome();
        const environment = { KIMI_CODE_HOME: home };
        expect(
            await readKimiUsage({
                environment,
                fetch: (async () => Promise.reject(new Error("offline"))) as typeof fetch,
            }),
        ).toBeUndefined();
        expect(
            await readKimiUsage({
                environment,
                fetch: (async () => new Response("not json")) as typeof fetch,
            }),
        ).toBeUndefined();
        expect(
            await readKimiUsage({
                environment,
                fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch,
            }),
        ).toBeUndefined();
        await rm(join(home, "credentials", "account.json"));
        expect(
            await readKimiUsage({ environment, fetch: fakeKimi(OLD_TOKEN, []) }),
        ).toBeUndefined();
        expect(
            await readKimiUsage({ environment: { KIMI_CODE_HOME: join(home, "missing") } }),
        ).toBeUndefined();
    });

    it("never puts a token in a returned payload or a thrown error", async () => {
        const home = await kimiHome();
        const outcomes: string[] = [];
        for (const fetchImpl of [
            fakeKimi(OLD_TOKEN, []),
            fakeKimi(NEW_TOKEN, []),
            fakeKimi(NEW_TOKEN, [], 500),
            (async () => Promise.reject(new Error(`boom ${OLD_TOKEN}`))) as typeof fetch,
        ]) {
            await writeCredential(home, OLD_TOKEN);
            try {
                outcomes.push(
                    String(
                        JSON.stringify(
                            await readKimiUsage({
                                environment: { KIMI_CODE_HOME: home },
                                fetch: fetchImpl,
                            }),
                        ),
                    ),
                );
            } catch (error) {
                outcomes.push(String(error));
            }
        }
        for (const outcome of outcomes) {
            for (const secret of [OLD_TOKEN, NEW_TOKEN, REFRESH_TOKEN, ROTATED_REFRESH_TOKEN]) {
                expect(outcome).not.toContain(secret);
            }
        }
    });

    it("shows in agent_options usage as 5-hour and weekly windows, the exhausted weekly first", async () => {
        const home = await kimiHome();
        const usage = await readKimiUsage({
            environment: { KIMI_CODE_HOME: home },
            fetch: fakeKimi(OLD_TOKEN, []),
        });
        const text = formatAgentOptionsUsage({
            current: { harness: "kimi_code", provider: "kimi_code" },
            harnesses: [
                {
                    id: "kimi_code",
                    name: "Kimi Code",
                    providers: [
                        { id: "kimi_code", name: "Kimi Code", models: [], usage: usage ?? [] },
                    ],
                },
            ],
        } as never);
        expect(text).toBe("kimi_code: weekly out until 2026-12-14T00:00Z");
    });
});
