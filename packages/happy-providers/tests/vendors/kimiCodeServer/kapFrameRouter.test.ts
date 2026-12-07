import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type * as acp from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";

import type { KapFrame } from "@/vendors/kimiCodeServer/impl/kapServer.js";
import { kapFrameRouter } from "@/vendors/kimiCodeServer/impl/kapFrameRouter.js";

function fixture(name: string): KapFrame[] {
    return readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => (JSON.parse(line) as { frame: KapFrame }).frame);
}

type Update = Record<string, any>;
type Choose = (params: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;

function setup(sessionId: string, choose?: Choose) {
    const updates: Update[] = [];
    const permissions: acp.RequestPermissionRequest[] = [];
    const client = {
        sessionUpdate: vi.fn(async (params: acp.SessionNotification) => {
            expect(params.sessionId).toBe(sessionId);
            updates.push(params.update as Update);
        }),
        requestPermission: vi.fn(async (params: acp.RequestPermissionRequest) => {
            permissions.push(params);
            return choose === undefined
                ? ({ outcome: { outcome: "selected", optionId: "allow_once" } } as const)
                : await choose(params);
        }),
    } as unknown as acp.Client;
    const answers: [string, unknown][] = [];
    const answer = vi.fn(async (id: string, body: unknown) => {
        answers.push([id, body]);
    });
    const router = kapFrameRouter(sessionId, client, answer);
    return { router, client, updates, permissions, answers, answer };
}

const pick =
    (optionId: string): Choose =>
    async () => ({
        outcome: { outcome: "selected", optionId },
    });

function sessionOf(frames: KapFrame[]): string {
    return frames.find((frame) => typeof frame.session_id === "string")!.session_id!;
}

async function replay(name: string, choose?: Choose) {
    const frames = fixture(name);
    const run = setup(sessionOf(frames), choose);
    for (const frame of frames) run.router.route(frame);
    await run.router.flush();
    return { ...run, frames };
}

const approval = (id = "approval_1"): KapFrame => ({
    type: "interaction",
    session_id: "s1",
    interaction_id: id,
    status: "pending",
    tool_call_id: "tool_1",
    kind: "approval",
    request: { tool_name: "Write", action: "Writing a.txt" },
});

const question = (questions: unknown[]): KapFrame => ({
    type: "interaction",
    session_id: "s1",
    interaction_id: "question_1",
    status: "pending",
    tool_call_id: "tool_2",
    kind: "question",
    request: { questions },
});

describe("kapFrameRouter", () => {
    it("streams assistant text and reasoning as message and thought chunks", async () => {
        const { updates, frames } = await replay("q134-frames.jsonl");
        const finalText = (type: string) =>
            frames
                .filter((f) => f.type === "item.ended" && (f["item"] as Update)["type"] === type)
                .map((f) => (f["item"] as Update)["text"])
                .join("");
        const streamed = (kind: string) =>
            updates
                .filter((u) => u["sessionUpdate"] === kind)
                .map((u) => u["content"].text)
                .join("");
        expect(finalText("assistant_message")).not.toBe("");
        expect(streamed("agent_message_chunk")).toBe(finalText("assistant_message"));
        expect(finalText("reasoning")).not.toBe("");
        expect(streamed("agent_thought_chunk")).toBe(finalText("reasoning"));
    });

    it("maps a tool call through pending, in progress and completed with its kind and input", async () => {
        const { updates } = await replay("q134-frames.jsonl");
        const id = "tool_GJKKEMSTPOzbolNm6Mz89DdU";
        const bash = updates.filter((u) => u["toolCallId"] === id);
        expect(bash[0]).toMatchObject({
            sessionUpdate: "tool_call",
            kind: "execute",
            status: "pending",
            title: "Bash",
        });
        expect(bash.some((u) => u["status"] === "in_progress")).toBe(true);
        expect(bash.find((u) => u["rawInput"] !== undefined)).toMatchObject({
            sessionUpdate: "tool_call_update",
            rawInput: { command: "sleep 60", timeout: 65 },
            title: "sleep 60",
        });
        expect(bash.at(-1)).toMatchObject({
            sessionUpdate: "tool_call_update",
            status: "completed",
            content: [
                {
                    type: "content",
                    content: { type: "text", text: "Command executed successfully." },
                },
            ],
        });
    });

    it("turns a Write's file_io display into a diff", async () => {
        const { updates } = await replay("q134-frames.jsonl");
        const write = updates.filter((u) => u["toolCallId"] === "tool_PeFqKcshuxZpVsDlUwj3MNeG");
        expect(write[0]).toMatchObject({ sessionUpdate: "tool_call", kind: "edit" });
        expect(
            write.some(
                (u) => u["status"] === "pending" && u["sessionUpdate"] === "tool_call_update",
            ),
        ).toBe(true);
        expect(write.flatMap((u) => u["content"] ?? [])).toContainEqual({
            type: "diff",
            path: "/tmp/kap-proj-3c4es5qp/q4a.txt",
            newText: "hi",
        });
        expect(write.at(-1)).toMatchObject({ status: "completed" });
    });

    it("marks a rejected tool as failed with Kimi's error text", async () => {
        const { updates } = await replay("q134-frames.jsonl");
        const last = updates
            .filter((u) => u["toolCallId"] === "tool_1fEYVOClB8dgG7f7GDzkTH2q")
            .at(-1)!;
        expect(last["status"]).toBe("failed");
        expect(last["content"][0].content.text).toContain("rejected the approval request");
    });

    it("asks for permission and answers approved, rejected, or cancelled", async () => {
        const cases: [Choose, unknown][] = [
            [pick("allow_once"), { kind: "approval", decision: "approved" }],
            [pick("allow_always"), { kind: "approval", decision: "approved", scope: "session" }],
            [pick("reject_once"), { kind: "approval", decision: "rejected" }],
            [
                async () => ({ outcome: { outcome: "cancelled" } }),
                { kind: "approval", decision: "cancelled" },
            ],
        ];
        for (const [choose, body] of cases) {
            const { router, permissions, answers } = setup("s1", choose);
            router.route(approval());
            await router.flush();
            expect(permissions[0]).toMatchObject({
                sessionId: "s1",
                toolCall: { toolCallId: "tool_1", title: "Writing a.txt" },
            });
            expect(permissions[0]!.options.map((o) => [o.optionId, o.kind])).toEqual([
                ["allow_once", "allow_once"],
                ["allow_always", "allow_always"],
                ["reject_once", "reject_once"],
            ]);
            expect(answers).toEqual([["approval_1", body]]);
        }
    });

    it("aborts a permission request answered in Kimi's own UI", async () => {
        let release!: () => void;
        const { router, answers } = setup("s1", async () => {
            await new Promise<void>((resolve) => (release = resolve));
            return { outcome: { outcome: "selected", optionId: "allow_once" } };
        });
        router.route(approval());
        router.route({ ...approval(), status: "ended", outcome: "approved" });
        await router.flush(); // settles while the client's dialog is still open
        release();
        await Promise.resolve();
        expect(answers).toEqual([]);
    });

    it("maps a single-select question to options and answers with the option id", async () => {
        const frame = fixture("q6-question-frames.jsonl").find(
            (f) =>
                f.type === "interaction" && f["kind"] === "question" && f["status"] === "pending",
        )!;
        const { router, permissions, answers } = setup(frame.session_id!, pick("opt_0_1"));
        router.route(frame);
        await router.flush();
        expect(permissions[0]).toMatchObject({ toolCall: { title: "Pick a color: red or blue?" } });
        expect(permissions[0]!.options).toEqual([
            { optionId: "opt_0_0", name: "Red", kind: "allow_once" },
            { optionId: "opt_0_1", name: "Blue", kind: "allow_once" },
        ]);
        expect(answers).toEqual([
            [
                frame["interaction_id"],
                { kind: "question", answers: { q_0: { kind: "single", option_id: "opt_0_1" } } },
            ],
        ]);
    });

    it("dismisses a cancelled, multi-select or multi-question interaction", async () => {
        const opts = [{ id: "o1", label: "A" }];
        const one = { id: "q_0", question: "?", options: opts };
        const dismissed = [["question_1", { kind: "question", dismissed: true }]];

        const cancelled = setup("s1", async () => ({ outcome: { outcome: "cancelled" } }));
        cancelled.router.route(question([one]));
        await cancelled.router.flush();
        expect(cancelled.answers).toEqual(dismissed);

        for (const questions of [[one, { ...one, id: "q_1" }], [{ ...one, multi_select: true }]]) {
            const run = setup("s1");
            run.router.route(question(questions));
            await run.router.flush();
            expect(run.client.requestPermission).not.toHaveBeenCalled();
            expect(run.answers).toEqual(dismissed);
        }
    });

    it("reports context usage, the plan, the title, and error notices", async () => {
        const { router, updates } = setup("s1");
        router.route({
            type: "context",
            session_id: "s1",
            context_tokens: 12,
            max_context_tokens: 100,
        });
        router.route({
            type: "todo",
            session_id: "s1",
            items: [
                { title: "a", status: "pending" },
                { title: "b", status: "in_progress" },
                { title: "c", status: "done" },
            ],
        });
        router.route({ type: "session", change: "updated", session: { id: "s1", title: "T" } });
        router.route({
            type: "notice",
            session_id: "s1",
            level: "error",
            title: "Boom",
            detail: "bad",
        });
        router.route({ type: "notice", session_id: "s1", level: "warning", title: "Hmm" });
        await router.flush();
        expect(updates).toEqual([
            { sessionUpdate: "usage_update", used: 12, size: 100 },
            {
                sessionUpdate: "plan",
                entries: [
                    { content: "a", priority: "medium", status: "pending" },
                    { content: "b", priority: "medium", status: "in_progress" },
                    { content: "c", priority: "medium", status: "completed" },
                ],
            },
            { sessionUpdate: "session_info_update", title: "T" },
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Boom: bad" } },
        ]);
    });

    it("ignores frames for other sessions and turn frames", async () => {
        const { router, updates, client } = setup("s1");
        router.route({
            type: "context",
            session_id: "s2",
            context_tokens: 1,
            max_context_tokens: 2,
        });
        router.route({ type: "session", change: "updated", session: { id: "s2", title: "x" } });
        router.route({ type: "turn.started", session_id: "s1" });
        await router.flush();
        expect(updates).toEqual([]);
        expect(client.requestPermission).not.toHaveBeenCalled();
    });

    it("ignores sub-agent output but still asks for its approvals", async () => {
        const { router, updates, permissions } = setup("s1");
        router.route({
            type: "context",
            session_id: "s1",
            agent_id: "sub1",
            context_tokens: 1,
            max_context_tokens: 2,
        });
        router.route({
            type: "notice",
            session_id: "s1",
            agent_id: "sub1",
            level: "error",
            title: "x",
        });
        router.route({ ...approval(), agent_id: "sub1" });
        await router.flush();
        expect(updates).toEqual([]);
        expect(permissions).toHaveLength(1);
    });

    it("dismisses a question with no options without asking", async () => {
        const run = setup("s1");
        run.router.route(question([{ id: "q_0", question: "?", options: [] }]));
        await run.router.flush();
        expect(run.client.requestPermission).not.toHaveBeenCalled();
        expect(run.answers).toEqual([["question_1", { kind: "question", dismissed: true }]]);
    });

    it("answers cancelled when the client fails, and still rejects flush", async () => {
        const run = setup("s1", async () => {
            throw new Error("dialog crashed");
        });
        run.router.route(approval());
        await expect(run.router.flush()).rejects.toThrow("dialog crashed");
        expect(run.answers).toEqual([["approval_1", { kind: "approval", decision: "cancelled" }]]);
    });

    it("rejects flush when an update or an answer fails", async () => {
        const failing = setup("s1");
        (failing.client.sessionUpdate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error("update down"),
        );
        failing.router.route({
            type: "context",
            session_id: "s1",
            context_tokens: 1,
            max_context_tokens: 2,
        });
        await expect(failing.router.flush()).rejects.toThrow("update down");

        const run = setup("s1");
        run.answer.mockRejectedValueOnce(new Error("answer down"));
        run.router.route(approval());
        await expect(run.router.flush()).rejects.toThrow("answer down");
        await expect(run.router.flush()).resolves.toBeUndefined();
    });

    it("forgets a failure from before reset, so it cannot fail the next prompt", async () => {
        const idle = setup("s1");
        (idle.client.sessionUpdate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error("update down"),
        );
        idle.router.route({
            type: "context",
            session_id: "s1",
            context_tokens: 1,
            max_context_tokens: 2,
        });
        await vi.waitFor(() => expect(idle.client.sessionUpdate).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 0));
        idle.router.reset();
        await expect(idle.router.flush()).resolves.toBeUndefined();
    });
});
