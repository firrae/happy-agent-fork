import type { SessionReasoningEffort } from "@/core/SessionRunRequest.js";
import {
    acpSpawnConnect,
    foreignAgentLaunch,
    foreignAgentModelName,
    type ForeignAgent,
    type ForeignAgentModel,
} from "@/vendors/foreignAgents/ForeignAgent.js";

type KimiEffort = "low" | "high" | "max";

interface KimiCatalogEntry {
    readonly contextWindow: number;
    /** Efforts the model's `thinking` option accepts; none means the model takes no `thinking`. */
    readonly efforts?: readonly KimiEffort[];
    readonly defaultEffort?: KimiEffort;
}

const KIMI_EFFORTS: readonly KimiEffort[] = ["low", "high", "max"];
const MILLION = 1_048_576;
const QUARTER_MILLION = 262_144;

// shortcut: hard-coded from Kimi 2.7.3's /api/v1/models; read max_context_size from KAP when the C driver lands.
const CATALOG: Readonly<Record<string, KimiCatalogEntry>> = {
    "kimi-code/kimi-for-coding": { contextWindow: MILLION, defaultEffort: "max" },
    "kimi-code/kimi-for-coding-highspeed": { contextWindow: QUARTER_MILLION, efforts: [] },
    "kimi-code/k3": { contextWindow: MILLION },
    "kimi-code/k3.1-pro": { contextWindow: MILLION },
    "kimi-code/k3.1-pro-highspeed": { contextWindow: MILLION },
    "kimi-code/k3-256k": { contextWindow: QUARTER_MILLION },
};

/** Efforts Kimi accepts for an agent model value; unknown models get the full set. */
function effortsOf(value: string): readonly KimiEffort[] {
    return CATALOG[value]?.efforts ?? KIMI_EFFORTS;
}

/**
 * Kimi Code through its own ACP server, `kimi acp`, signed in with Kimi's own login, so Happy
 * hands it no credentials. Models come from Kimi's selector (`kimi-code/<model>`); sizes and
 * efforts come from the catalog above, with fallbacks for models Kimi adds later. Happy's
 * permission modes map onto Kimi's `plan`, `default`, `auto` and `yolo` modes.
 */
export const kimiCodeAgent: ForeignAgent = {
    type: "kimi-code",
    label: "Kimi Code",
    modelPrefix: "kimi-code",
    connect: (start) =>
        acpSpawnConnect(foreignAgentLaunch(start, { command: "kimi", args: ["acp"] })),
    models: [],
    modelsFromSelector: (values) =>
        values.map(({ value, name }): ForeignAgentModel => {
            const entry = CATALOG[value];
            const efforts = effortsOf(value);
            const noEfforts = efforts.length === 0;
            return {
                id: `kimi-code/${value}`,
                name: `Kimi · ${name}`,
                contextWindow: entry?.contextWindow ?? QUARTER_MILLION,
                effortLevels: noEfforts ? ["medium"] : efforts,
                defaultEffort: noEfforts ? "medium" : (entry?.defaultEffort ?? "high"),
            };
        }),
    profile: {
        modelOptions: (selected, effort?: SessionReasoningEffort) => {
            const name = foreignAgentModelName("kimi-code", selected);
            if (name === undefined) return [];
            const model = { configId: "model", value: name };
            const thinking = (effortsOf(name) as readonly (string | undefined)[]).includes(effort)
                ? [{ configId: "thinking", value: effort! }]
                : [];
            return [model, ...thinking];
        },
        permissionOptions: (mode) => [
            {
                configId: "mode",
                value:
                    mode === "read_only"
                        ? "plan"
                        : mode === "workspace_write"
                          ? "default"
                          : mode === "auto"
                            ? "auto"
                            : "yolo",
            },
        ],
    },
    credentialEnvironment: () => ({}),
};
