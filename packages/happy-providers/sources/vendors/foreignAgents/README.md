# Foreign agents

The other vendors' agents Happy can drive as a whole, one per harness type. Each is data around
the shared session in [`protocol/acp`](../../protocol/acp/README.md): how to reach the agent, the
models assumed before it has been asked, how its model selector becomes Happy models, how a Happy
model, effort and permission mode become its own options, and how credentials reach it.

| Type          | Reached through                                                      | Happy tools reach it through                         |
| ------------- | -------------------------------------------------------------------- | ---------------------------------------------------- |
| `claude-code` | Claude Agent SDK ([`claudeAgent`](../claudeAgent/README.md))         | SDK `mcpServers` (HTTP)                              |
| `codex-cli`   | `codex app-server` ([`codexAppServer`](../codexAppServer/README.md)) | `mcp_servers` thread config (HTTP)                   |
| `antigravity` | ACP, `agy acp` (1.5.5 or newer)                                      | ACP `mcpServers` (HTTP)                              |
| `opencode`    | ACP, `opencode acp`                                                  | ACP `mcpServers` (HTTP)                              |
| `kimi-code`   | KAP, `kimi web`                                                      | ACP `mcpServers` (HTTP)                              |
| `acp`         | ACP, to the configured `command`                                     | ACP `mcpServers` (HTTP), when the agent accepts them |

Claude Code and Codex have typed APIs, so they use first-party drivers that present themselves
as an ACP connection and take steering mid-turn. ACP is for agents without such an API.

Model IDs are `<type>/<the agent's model value>`, or `acp/<harness>/<model>` for a configured ACP
agent (Kimi Code's values already carry the prefix). Their family is `foreign`, so they receive no
Happy vendor tools: a foreign agent already has its own filesystem and shell. The models a type
lists here are only assumed until the agent reports its own through `modelsFromSelector`; OpenCode,
Kimi Code and the generic `acp` agent assume none. Codex CLI runs the pinned `@openai/codex` this package
depends on, else a `codex` on PATH, else the pinned release through `npx`.

Antigravity is started as `agy acp`, without `--dangerously-skip-permissions`, after checking
that `agy --version` is at least 1.5.5. It takes HTTP `mcpServers` over ACP although it does not
advertise `mcpCapabilities`, so its initialize answer is read as accepting them. Its model
selector lists base names (`gemini-3.8-flash`) with a separate `thought_level` option, and its
modes are `plan`, `accept-edits`, and `auto`. It never asks before an MCP call, and it registers
only small MCP tools as functions: larger ones, `create_agent` among them, are left for its model
to load from a schema file, which it does not reliably do.

Kimi Code is driven over KAP: Happy runs `kimi web --json --port 0` and talks to it directly
(`vendors/kimiCodeServer/`). A configured `args` is ignored. It signs in with Kimi's own login, so
Happy passes it no credentials. A steer reaches Kimi at once only while a main-agent shell
command is running: Happy moves that command to the background. Otherwise the steer waits until
the current tool finishes. Kimi loads only Happy's MCP bridge, not the servers in the user's own
`~/.kimi-code/mcp.json`. Kimi's approvals and single-choice questions reach the person, and the
session reports live context usage. Its model values are already `kimi-code/<model>`, Happy's
prefix, so Happy IDs are those values unchanged (`kimi-code/k3`); values without that prefix are
not offered. Context windows, thinking efforts and the default effort come from Kimi's `/models`,
through each value's meta; a value without meta gets 262,144 and `low`, `high`, `max`. A model with
no efforts takes no `thinking` option, and the driver drops an effort a model lacks. Happy's
permission modes map onto its `plan`, `default`, `auto` and `yolo` modes. To let Kimi load Happy's
tools on demand, set `KIMI_CODE_EXPERIMENTAL_TOOL_SELECT=1` and `[mcp]` `default_deferred = true`
in Kimi's `config.toml`. Both are needed.

## Files

- `ForeignAgent.ts` — the contract each agent fills in, and shared helpers.
- `foreignAgents.ts` — every built-in agent, by harness type, and the agent behind a harness.
- `claudeCodeAgent.ts`, `codexCliAgent.ts`, `antigravityAgent.ts`, `opencodeAgent.ts`,
  `kimiCodeAgent.ts`, `acpGenericAgent.ts` — one each.
