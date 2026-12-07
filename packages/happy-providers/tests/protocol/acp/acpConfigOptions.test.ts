import type * as acp from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { acpSelectValues } from "@/protocol/acp/impl/acpConfigOptions.js";

it("acpSelectValues keeps _meta", () => {
    const option = {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "a",
        options: [
            { value: "a", name: "A", _meta: { contextWindow: 5 } },
            { value: "b", name: "B" },
        ],
    } as acp.SessionConfigOption;
    expect(acpSelectValues(option)).toEqual([
        { value: "a", name: "A", meta: { contextWindow: 5 } },
        { value: "b", name: "B" },
    ]);
});
