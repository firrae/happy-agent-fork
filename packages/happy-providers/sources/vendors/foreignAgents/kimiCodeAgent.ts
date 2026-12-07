import type { SessionReasoningEffort } from "@/core/SessionRunRequest.js";
import type { AcpPermissionMode } from "@/protocol/acp/AcpProvider.js";
import { kimiCodeServerConnect } from "@/vendors/kimiCodeServer/kimiCodeServerConnect.js";
import {
    foreignAgentLaunch,
    type ForeignAgent,
    type ForeignAgentModel,
} from "@/vendors/foreignAgents/ForeignAgent.js";

const FALLBACK_CONTEXT_WINDOW = 262_144;
const FALLBACK_EFFORTS: readonly SessionReasoningEffort[] = ["low", "high", "max"];

/** Kimi's mode for each Happy permission mode; the Record keeps this exhaustive. */
const KIMI_MODES: Record<AcpPermissionMode, string> = {
    read_only: "plan",
    workspace_write: "default",
    auto: "auto",
    full_access: "yolo",
};

/**
 * Kimi Code through `kimi web`, driven over KAP, signed in with Kimi's own login, so Happy hands
 * it no credentials. Kimi's model values already read `kimi-code/<model>`, Happy's prefix, so
 * each is the Happy model ID unchanged and goes back to Kimi as-is; window and efforts come from
 * the value's meta (Kimi's `/models`), with fallbacks when it has none. Happy's permission modes
 * map onto Kimi's `plan`, `default`, `auto` and `yolo` modes.
 */
export const kimiCodeAgent: ForeignAgent = {
    type: "kimi-code",
    label: "Kimi Code",
    modelPrefix: "kimi-code",
    connect: (start) =>
        kimiCodeServerConnect(foreignAgentLaunch(start, { command: "kimi", args: [] })),
    models: [],
    modelsFromSelector: (values) =>
        values
            // shortcut: Kimi qualifies its own models; an unqualified value could not round-trip through the prefix, so it is not offered.
            .filter(({ value }) => value.startsWith("kimi-code/"))
            .map(({ value, name, meta }): ForeignAgentModel => {
                const efforts = Array.isArray(meta?.["efforts"])
                    ? (meta["efforts"] as SessionReasoningEffort[])
                    : FALLBACK_EFFORTS;
                const defaultEffort = efforts.find((e) => e === meta?.["defaultEffort"]);
                const window = meta?.["contextWindow"];
                return {
                    id: value,
                    name: `Kimi · ${name}`,
                    contextWindow: typeof window === "number" ? window : FALLBACK_CONTEXT_WINDOW,
                    effortLevels: efforts.length === 0 ? ["medium"] : efforts,
                    defaultEffort: efforts.length === 0 ? "medium" : (defaultEffort ?? "high"),
                };
            }),
    profile: {
        modelOptions: (selected, effort?: SessionReasoningEffort) => {
            if (selected === undefined || !selected.startsWith("kimi-code/")) return [];
            // The driver drops an effort the model does not support.
            const thinking = effort === undefined ? [] : [{ configId: "thinking", value: effort }];
            return [{ configId: "model", value: selected }, ...thinking];
        },
        permissionOptions: (mode) => [{ configId: "mode", value: KIMI_MODES[mode] }],
    },
    credentialEnvironment: () => ({}),
};
