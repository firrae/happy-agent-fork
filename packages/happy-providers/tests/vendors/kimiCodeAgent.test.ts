import { expect, it } from "vitest";
import { kimiCodeAgent } from "@/vendors/foreignAgents/kimiCodeAgent.js";

const sel = (value: string, name: string) => ({ value, name });
const all = kimiCodeAgent.modelsFromSelector([
    sel("kimi-code/kimi-for-coding", "K2.8 Preview"),
    sel("kimi-code/kimi-for-coding-highspeed", "K2.7 Code Highspeed"),
    sel("kimi-code/k3-256k", "K3-256k"),
    sel("kimi-code/k9", "K9"),
]);
it("names, windows and efforts come from Kimi's catalog", () => {
    expect(all[0]).toEqual({
        id: "kimi-code/kimi-for-coding",
        name: "Kimi · K2.8 Preview",
        contextWindow: 1_048_576,
        effortLevels: ["low", "high", "max"],
        defaultEffort: "max",
    });
    expect(all[1]).toMatchObject({
        contextWindow: 262_144,
        effortLevels: ["medium"],
        defaultEffort: "medium",
    });
    expect(all[2]).toMatchObject({ contextWindow: 262_144, defaultEffort: "high" });
});
it("keeps models Kimi adds later, with fallbacks", () => {
    expect(all[3]).toMatchObject({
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
it("sends max thinking for models that accept it", () => {
    for (const id of ["kimi-code/k3", "kimi-code/kimi-for-coding"])
        expect(kimiCodeAgent.profile.modelOptions!(id, "max")).toEqual([
            { configId: "model", value: id },
            { configId: "thinking", value: "max" },
        ]);
});
it("drops selector values without the kimi-code/ prefix", () => {
    expect(kimiCodeAgent.modelsFromSelector([sel("k3", "K3")])).toEqual([]);
});
it("never sends thinking for a model without efforts, or for efforts Kimi lacks", () => {
    expect(
        kimiCodeAgent.profile.modelOptions!("kimi-code/kimi-for-coding-highspeed", "max"),
    ).toEqual([{ configId: "model", value: "kimi-code/kimi-for-coding-highspeed" }]);
    for (const effort of ["minimal", "medium", "xhigh", undefined] as const)
        expect(kimiCodeAgent.profile.modelOptions!("kimi-code/k3", effort)).toHaveLength(1);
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
