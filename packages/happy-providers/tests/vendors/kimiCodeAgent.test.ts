import { expect, it } from "vitest";
import { kimiCodeAgent } from "@/vendors/foreignAgents/kimiCodeAgent.js";

const sel = (value: string, name: string, meta?: Record<string, unknown>) => ({
    value,
    name,
    ...(meta === undefined ? {} : { meta }),
});
const all = kimiCodeAgent.modelsFromSelector([
    sel("kimi-code/k3", "K3", {
        efforts: ["low", "high", "max"],
        defaultEffort: "max",
        contextWindow: 1_048_576,
    }),
    sel("kimi-code/fast", "Fast", { efforts: [], contextWindow: 131_072 }),
    sel("kimi-code/k9", "K9"),
]);
it("windows, efforts and default effort come from each value's meta", () => {
    expect(all[0]).toEqual({
        id: "kimi-code/k3",
        name: "Kimi · K3",
        contextWindow: 1_048_576,
        effortLevels: ["low", "high", "max"],
        defaultEffort: "max",
    });
    expect(all[1]).toMatchObject({
        contextWindow: 131_072,
        effortLevels: ["medium"],
        defaultEffort: "medium",
    });
});
it("falls back for a value without meta", () => {
    expect(all[2]).toEqual({
        id: "kimi-code/k9",
        name: "Kimi · K9",
        contextWindow: 262_144,
        effortLevels: ["low", "high", "max"],
        defaultEffort: "high",
    });
});
it("sets model and thinking", () => {
    expect(kimiCodeAgent.profile.modelOptions!("kimi-code/k3", "low")).toEqual([
        { configId: "model", value: "kimi-code/k3" },
        { configId: "thinking", value: "low" },
    ]);
});
it("sends thinking for any effort and leaves unsupported ones to the driver", () => {
    for (const effort of ["low", "medium", "max"] as const)
        expect(kimiCodeAgent.profile.modelOptions!("kimi-code/k3", effort)).toEqual([
            { configId: "model", value: "kimi-code/k3" },
            { configId: "thinking", value: effort },
        ]);
    expect(kimiCodeAgent.profile.modelOptions!("kimi-code/k3", undefined)).toHaveLength(1);
});
it("drops selector values without the kimi-code/ prefix", () => {
    expect(kimiCodeAgent.modelsFromSelector([sel("k3", "K3")])).toEqual([]);
});
it("ignores other harnesses' models", () => {
    expect(kimiCodeAgent.profile.modelOptions!("opencode/openai/gpt-5.5", "low")).toEqual([]);
});
it("maps Happy permission modes onto Kimi modes", () => {
    const mode = (m: string) => kimiCodeAgent.profile.permissionOptions!(m as never)[0]!.value;
    expect([mode("read_only"), mode("workspace_write"), mode("auto"), mode("full_access")]).toEqual(
        ["plan", "default", "auto", "yolo"],
    );
});
it("passes no Happy-held credentials (Kimi uses its own login)", () => {
    expect(kimiCodeAgent.credentialEnvironment({ apiKey: "x" })).toEqual({});
});
