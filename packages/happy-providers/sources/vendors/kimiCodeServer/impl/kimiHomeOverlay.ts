import type * as acp from "@agentclientprotocol/sdk";
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Dirs Kimi creates lazily; made in the real home first so the overlay links them instead of forking them. */
const LAZY_DIRS = ["file-history", "user-history", "skills", "plugins"];

/** Per-process state, or files Kimi replaces atomically (a replaced link would fork the file). */
const isDenied = (name: string): boolean =>
    ["mcp.json", "logs", "cache", "telemetry", "projects.json", ".projects-write-lock"].includes(
        name,
    ) || name.startsWith("server");

export function kimiRealHome(env: NodeJS.ProcessEnv): string {
    return env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
}

/**
 * A temp `KIMI_CODE_HOME` that symlinks the real one but has its own `mcp.json`, so one `kimi web`
 * process sees only this connection's MCP bridge. `afterLink` is a test seam run before the self-check.
 */
export async function createKimiHomeOverlay(
    realHome: string,
    servers: readonly acp.McpServer[],
    hooks: { afterLink?: (home: string) => void } = {},
): Promise<{ home: string; remove(): Promise<void> }> {
    const home = await mkdtemp(join(tmpdir(), "kimi-overlay-"));
    const remove = (): Promise<void> => rm(home, { recursive: true, force: true });
    try {
        await Promise.all(LAZY_DIRS.map((d) => mkdir(join(realHome, d), { recursive: true })));
        const linked = (await readdir(realHome)).filter((name) => !isDenied(name));
        await Promise.all(linked.map((name) => symlink(join(realHome, name), join(home, name))));

        // Inline headers: Kimi 2.7.3 ignores bearer_token_env_var. Never log this file.
        const mcpServers = Object.fromEntries(
            servers.flatMap((s) =>
                "type" in s && s.type === "http"
                    ? [
                          [
                              s.name,
                              {
                                  url: s.url,
                                  headers: Object.fromEntries(
                                      s.headers.map((h) => [h.name, h.value]),
                                  ),
                              },
                          ],
                      ]
                    : [],
            ),
        );
        await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers }), { mode: 0o600 });

        hooks.afterLink?.(home);
        for (const name of linked) {
            if (!(await lstat(join(home, name))).isSymbolicLink()) {
                throw new Error(`Kimi home overlay entry ${name} is not a symlink`);
            }
        }
    } catch (error) {
        await remove();
        throw error;
    }
    return { home, remove };
}
