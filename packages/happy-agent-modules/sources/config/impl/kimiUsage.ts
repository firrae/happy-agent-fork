import { randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { parse } from "smol-toml";

import type { ProviderUsage, ProviderUsageWindow } from "@slopus/happy-providers";

import type { HarnessUsageWindow } from "./harnessUsage.js";

/** The client id Kimi Code's own sign-in uses; its refresh grant is bound to it. */
const KIMI_OAUTH_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const KIMI_PROVIDER_ID = "managed:kimi-code";
const REQUEST_TIMEOUT_MS = 10_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

const credentialSchema = Type.Object(
    {
        access_token: Type.String({ minLength: 1 }),
        refresh_token: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: true },
);
type KimiCredential = Static<typeof credentialSchema>;

const tokenResponseSchema = Type.Object(
    {
        access_token: Type.String({ minLength: 1 }),
        refresh_token: Type.Optional(Type.String({ minLength: 1 })),
        expires_in: Type.Optional(Type.Number()),
        scope: Type.Optional(Type.String()),
        token_type: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
);

const usageWindowSchema = Type.Object(
    {
        used_ratio: Type.Union([Type.Number(), Type.Null()]),
        reset_time: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    },
    { additionalProperties: true },
);
const usagesSchema = Type.Object(
    { usages: Type.Record(Type.String(), Type.Unknown()) },
    { additionalProperties: true },
);

/** The windows `agent_options` shows, in the order the reference script checks them. */
const WINDOWS = [
    { field: "fiveHour", window: "5-hour limit remaining" },
    { field: "weekly", window: "Weekly limit remaining" },
    { field: "monthly", window: "Monthly limit remaining" },
] as const;

export interface KimiUsageOptions {
    readonly environment: NodeJS.ProcessEnv;
    /** The Happy account the reading is for. */
    readonly providerId: string;
    /** For tests; defaults to the global `fetch`. */
    readonly fetch?: typeof fetch;
    /** For tests; defaults to `Date.now`. */
    readonly now?: () => number;
}

/** What a read found: the account's usage, a sign-in that is gone, or nothing it could tell. */
export type KimiUsageRead =
    | { readonly kind: "usage"; readonly usage: ProviderUsage }
    | { readonly kind: "signed_out" }
    | { readonly kind: "unavailable" };

const UNAVAILABLE: KimiUsageRead = { kind: "unavailable" };
const SIGNED_OUT: KimiUsageRead = { kind: "signed_out" };

/**
 * The signed-in Kimi Code account's quota, from the same `/usages` endpoint the Kimi site reads.
 * The base URL and OAuth host come from Kimi's own `config.toml`, the token from its credential
 * file. A 401 re-reads the credential first, since the Kimi CLI may have renewed it, and renews it
 * once itself only if that did not help; the request is retried at most once. The account is
 * signed out when it has no credential, or Kimi refuses to renew it. Anything else that goes wrong
 * is unavailable. The token never leaves this function: nothing it throws or returns carries it.
 */
export async function readKimiUsage(options: KimiUsageOptions): Promise<KimiUsageRead> {
    const doFetch = options.fetch ?? fetch;
    const home = kimiHome(options.environment);
    const first = await readCredential(home);
    if (first === undefined) return SIGNED_OUT;
    const settings = await readKimiSettings(home);
    if (settings === undefined) return UNAVAILABLE;

    let response = await requestUsages(doFetch, settings.baseUrl, first.credential.access_token);
    if (response?.status === 401) {
        const reread = await readCredential(home);
        let token = reread?.credential.access_token;
        if (token === undefined || token === first.credential.access_token) {
            const renewed = await renewCredential(
                doFetch,
                settings.oauthHost,
                first.path,
                first.credential.access_token,
            );
            if (renewed === "rejected") return SIGNED_OUT;
            token = renewed;
        }
        response =
            token === undefined ? undefined : await requestUsages(doFetch, settings.baseUrl, token);
    }
    if (response?.status !== 200) return UNAVAILABLE;
    const usage = mapUsages(response.body, options.providerId, (options.now ?? Date.now)());
    return usage === undefined ? UNAVAILABLE : { kind: "usage", usage };
}

function kimiHome(environment: NodeJS.ProcessEnv): string {
    return environment["KIMI_CODE_HOME"]?.trim() || join(homedir(), ".kimi-code");
}

async function readKimiSettings(
    home: string,
): Promise<{ readonly baseUrl: string; readonly oauthHost: string } | undefined> {
    try {
        const config = parse(await readFile(join(home, "config.toml"), "utf8"));
        const providers = config["providers"] as
            | Record<string, Record<string, unknown>>
            | undefined;
        const provider = providers?.[KIMI_PROVIDER_ID];
        const baseUrl = provider?.["base_url"];
        const oauth = provider?.["oauth"] as Record<string, unknown> | undefined;
        const oauthHost = oauth?.["oauth_host"];
        if (typeof baseUrl !== "string" || typeof oauthHost !== "string") return undefined;
        return { baseUrl: baseUrl.replace(/\/+$/u, ""), oauthHost: oauthHost.replace(/\/+$/u, "") };
    } catch {
        return undefined;
    }
}

/** The first credential file, as the Kimi CLI's own reference script reads it. */
async function readCredential(
    home: string,
): Promise<{ readonly path: string; readonly credential: KimiCredential } | undefined> {
    try {
        const directory = join(home, "credentials");
        const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
        const name = names[0];
        if (name === undefined) return undefined;
        const path = join(directory, name);
        const value: unknown = JSON.parse(await readFile(path, "utf8"));
        return Value.Check(credentialSchema, value) ? { path, credential: value } : undefined;
    } catch {
        return undefined;
    }
}

async function requestUsages(
    doFetch: typeof fetch,
    baseUrl: string,
    token: string,
): Promise<{ readonly status: number; readonly body?: unknown } | undefined> {
    try {
        const response = await doFetch(`${baseUrl}/usages`, {
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.status !== 200) return { status: response.status };
        return { status: 200, body: await response.json() };
    } catch {
        return undefined;
    }
}

/**
 * Renew the access token as the Kimi CLI does: a form POST of the refresh grant to the OAuth host.
 * The credential file is shared with the CLI and refresh tokens may rotate, so the renewal holds a
 * lock file beside it, re-checks the file under that lock, and replaces it atomically.
 */
async function renewCredential(
    doFetch: typeof fetch,
    oauthHost: string,
    path: string,
    rejectedToken: string,
): Promise<string | "rejected" | undefined> {
    const release = await acquireLock(`${path}.lock`);
    if (release === undefined) return undefined;
    try {
        // Someone else may have renewed it while this waited for the lock.
        const current = JSON.parse(await readFile(path, "utf8")) as unknown;
        if (!Value.Check(credentialSchema, current)) return undefined;
        if (current.access_token !== rejectedToken) return current.access_token;
        if (current.refresh_token === undefined) return "rejected";

        const response = await doFetch(`${oauthHost}/api/oauth/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: KIMI_OAUTH_CLIENT_ID,
                grant_type: "refresh_token",
                refresh_token: current.refresh_token,
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        // Kimi answers a refresh token it no longer accepts with 400, 401, or 403.
        if ([400, 401, 403].includes(response.status)) return "rejected";
        if (response.status !== 200) return undefined;
        const tokens: unknown = await response.json();
        if (!Value.Check(tokenResponseSchema, tokens)) return undefined;
        const expiresIn = tokens.expires_in;
        const renewed = {
            ...(current as Record<string, unknown>),
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token ?? current.refresh_token,
            ...(expiresIn === undefined
                ? {}
                : { expires_in: expiresIn, expires_at: Math.floor(Date.now() / 1000 + expiresIn) }),
            ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
            ...(tokens.token_type === undefined ? {} : { token_type: tokens.token_type }),
        };
        const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
        await writeFile(temporary, JSON.stringify(renewed), { mode: 0o600 });
        await rename(temporary, path);
        return tokens.access_token;
    } catch {
        return undefined;
    } finally {
        await release();
    }
}

/** An exclusive-create lock file, taken over once it is older than any renewal should last. */
async function acquireLock(lockPath: string): Promise<(() => Promise<void>) | undefined> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        try {
            const handle = await open(lockPath, "wx", 0o600);
            await handle.close();
            return async () => {
                await rm(lockPath, { force: true });
            };
        } catch {
            const age = await staleness(lockPath);
            if (age > LOCK_STALE_MS) await rm(lockPath, { force: true });
            else if (Date.now() >= deadline) return undefined;
            else await new Promise((resolve) => setTimeout(resolve, 100));
        }
    }
}

async function staleness(path: string): Promise<number> {
    try {
        return Date.now() - (await stat(path)).mtimeMs;
    } catch {
        return 0;
    }
}

const FIVE_HOURS_MS = 5 * 3_600_000;
const WEEK_MS = 7 * 86_400_000;

/** Kimi's windows as a Happy usage reading; a window that is absent or has no ratio is left out. */
function mapUsages(body: unknown, providerId: string, now: number): ProviderUsage | undefined {
    if (!Value.Check(usagesSchema, body)) return undefined;
    const window = (key: string, durationMs: number | null): ProviderUsageWindow | null => {
        const entry = body.usages[key];
        if (!Value.Check(usageWindowSchema, entry) || entry.used_ratio === null) return null;
        const resetsAt = Date.parse(entry.reset_time ?? "");
        return {
            usedPercent: Math.min(100, Math.max(0, Math.round(entry.used_ratio * 1000) / 10)),
            resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
            startsAt: null,
            durationMs,
        };
    };
    const windows = {
        fiveHour: window("limit_5h", FIVE_HOURS_MS),
        weekly: window("limit_7d", WEEK_MS),
        monthly: window("limit_month_code", null),
    };
    return {
        providerId,
        vendor: "kimi",
        capturedAt: now,
        planName: null,
        exhausted: Object.values(windows).some(
            (value) => value !== null && value.usedPercent >= 100,
        ),
        windows,
        credits: null,
    };
}

/** A Kimi reading as the rows `agent_options` shows an agent. */
export function kimiHarnessWindows(usage: ProviderUsage): readonly HarnessUsageWindow[] {
    return WINDOWS.flatMap(({ field, window }) => {
        const value = usage.windows[field];
        return value === null
            ? []
            : [
                  {
                      scope: "",
                      window,
                      remainingPercent: Math.round((100 - value.usedPercent) * 10) / 10,
                      resetsAt:
                          value.resetsAt === null ? null : new Date(value.resetsAt).toISOString(),
                  },
              ];
    });
}
