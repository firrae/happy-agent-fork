import type { SessionReasoningEffort } from "@/core/SessionRunRequest.js";
import type { AcpPermissionMode } from "@/protocol/acp/AcpProvider.js";
import {
    acpSpawnConnect,
    foreignAgentLaunch,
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

/** Kimi's mode for each Happy permission mode; the Record keeps this exhaustive. */
const KIMI_MODES: Record<AcpPermissionMode, string> = {
    read_only: "plan",
    workspace_write: "default",
    auto: "auto",
    full_access: "yolo",
};

/** Efforts Kimi accepts for an agent model value; unknown models get the full set. */
function effortsOf(value: string): readonly KimiEffort[] {
    return CATALOG[value]?.efforts ?? KIMI_EFFORTS;
}

/**
 * Kimi Code through its own ACP server, `kimi acp`, signed in with Kimi's own login, so Happy
 * hands it no credentials. Kimi's model values already read `kimi-code/<model>`, Happy's prefix
 * for this agent, so each is the Happy model ID unchanged and goes back to Kimi as-is; sizes and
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
        values
            // shortcut: Kimi qualifies its own models; an unqualified value could not round-trip through the prefix, so it is not offered.
            .filter(({ value }) => value.startsWith("kimi-code/"))
            .map(({ value, name }): ForeignAgentModel => {
                const entry = CATALOG[value];
                const efforts = effortsOf(value);
                const noEfforts = efforts.length === 0;
                return {
                    id: value,
                    name: `Kimi · ${name}`,
                    contextWindow: entry?.contextWindow ?? QUARTER_MILLION,
                    effortLevels: noEfforts ? ["medium"] : efforts,
                    defaultEffort: noEfforts ? "medium" : (entry?.defaultEffort ?? "high"),
                };
            }),
    profile: {
        modelOptions: (selected, effort?: SessionReasoningEffort) => {
            if (selected === undefined || !selected.startsWith("kimi-code/")) return [];
            const efforts: readonly string[] = effortsOf(selected);
            const thinking =
                effort !== undefined && efforts.includes(effort)
                    ? [{ configId: "thinking", value: effort }]
                    : [];
            return [{ configId: "model", value: selected }, ...thinking];
        },
        permissionOptions: (mode) => [{ configId: "mode", value: KIMI_MODES[mode] }],
    },
    credentialEnvironment: () => ({}),
};
