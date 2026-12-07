import type * as acp from "@agentclientprotocol/sdk";

import type { KapFrame } from "./kapServer.js";

type Json = Record<string, any>;

const OPTIONS: acp.PermissionOption[] = [
    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
    { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];

const TOOL_KINDS: Record<string, acp.ToolKind> = {
    Bash: "execute",
    Write: "edit",
    Edit: "edit",
    Read: "read",
    Grep: "search",
    Glob: "search",
    FetchURL: "fetch",
    WebSearch: "fetch",
};

/**
 * Route one KAP session's frames to ACP: message, thought, tool call, plan, usage and title
 * updates, plus approvals and questions put to the client and answered back to Kimi.
 *
 * It holds no prompt state: every frame of the session is routed whether or not a prompt is
 * open, because Kimi starts turns of its own. Turn, task, agent and user_message frames belong
 * to the driver and are ignored here. `flush` waits for everything issued so far and rejects
 * with the first failure of a session update or an answer, so none is lost silently. `reset`
 * forgets earlier failures, so one from an idle or autonomous turn does not fail the next prompt.
 */
export function kapFrameRouter(
    sessionId: string,
    client: acp.Client,
    answer: (interactionId: string, body: unknown) => Promise<void>,
): { route(frame: KapFrame): void; flush(): Promise<void>; reset(): void } {
    const itemTypes = new Map<string, string>();
    /** Permission requests still open, by interaction id; calling it settles one answered in Kimi's UI. */
    const open = new Map<string, () => void>();
    const inflight = new Set<Promise<unknown>>();
    const errors: unknown[] = [];
    let tail: Promise<unknown> = Promise.resolve();
    let title: string | undefined;

    const track = (work: Promise<unknown>): void => {
        const done = work.catch((error: unknown) => void errors.push(error));
        inflight.add(done);
        void done.finally(() => inflight.delete(done));
    };
    // Updates go out one at a time, in the order the frames arrived.
    const emit = (update: acp.SessionUpdate): void => {
        const sent = tail.then(() => client.sessionUpdate({ sessionId, update }));
        tail = sent.catch(() => undefined);
        track(sent);
    };
    const text = (kind: "agent_message_chunk" | "agent_thought_chunk", value: unknown): void => {
        if (typeof value === "string" && value !== "") {
            emit({ sessionUpdate: kind, content: { type: "text", text: value } });
        }
    };

    function item(frame: Json): void {
        const { item_id: id, type, name } = frame["item"] as Json;
        itemTypes.set(id, type);
        if (type === "assistant_message") text("agent_message_chunk", frame["item"].text);
        else if (type === "reasoning") text("agent_thought_chunk", frame["item"].text);
        else if (type === "tool_call") {
            emit({
                sessionUpdate: "tool_call",
                toolCallId: id,
                title: name,
                kind: TOOL_KINDS[name] ?? "other",
                status: "pending",
            });
        }
    }

    function updated(frame: Json): void {
        const set = frame["set"] as Json;
        if (itemTypes.get(frame["item_id"]) !== "tool_call") return;
        const update: Json = { sessionUpdate: "tool_call_update", toolCallId: frame["item_id"] };
        if (set["stage"] === "awaiting_approval") update["status"] = "pending";
        if (set["stage"] === "executing") update["status"] = "in_progress";
        if (set["input"] !== undefined) update["rawInput"] = set["input"];
        const display = set["display"] as Json | undefined;
        if (display?.["kind"] === "command") update["title"] = display["command"];
        if (display?.["kind"] === "file_io" && typeof display["content"] === "string") {
            update["content"] = [
                { type: "diff", path: display["path"], newText: display["content"] },
            ];
        }
        if (Object.keys(update).length > 2) emit(update as acp.SessionUpdate);
    }

    function ended(frame: Json): void {
        const { item_id: id, type, outcome, output, error } = frame["item"] as Json;
        if (type !== "tool_call") return;
        const body = outcome === "completed" ? output : (error ?? output);
        emit({
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            status: outcome === "completed" ? "completed" : "failed",
            ...(typeof body === "string"
                ? { content: [{ type: "content", content: { type: "text", text: body } }] }
                : {}),
        });
    }

    function delta(frame: Json): void {
        const type = itemTypes.get(frame["item_id"]);
        if (frame["field"] === "text") {
            if (type === "assistant_message") text("agent_message_chunk", frame["delta"]);
            if (type === "reasoning") text("agent_thought_chunk", frame["delta"]);
        } else if (frame["field"] === "output" && type === "tool_call") {
            emit({
                sessionUpdate: "tool_call_update",
                toolCallId: frame["item_id"],
                content: [{ type: "content", content: { type: "text", text: frame["delta"] } }],
            });
        }
    }

    function interaction(frame: Json): void {
        const id = frame["interaction_id"] as string;
        if (frame["status"] === "ended") {
            open.get(id)?.();
            return;
        }
        if (frame["status"] !== "pending") return;
        if (frame["kind"] === "approval") track(approve(id, frame));
        else if (frame["kind"] === "question") track(ask(id, frame));
    }

    /**
     * The client's reply, or undefined once Kimi's own UI answered first. The client API takes no
     * AbortSignal, so the race settles this at once and the client's late result is dropped.
     * A client failure throws.
     */
    async function request(
        id: string,
        params: Omit<acp.RequestPermissionRequest, "sessionId">,
    ): Promise<acp.RequestPermissionResponse | undefined> {
        let abort!: () => void;
        const aborted = new Promise<undefined>((resolve) => (abort = () => resolve(undefined)));
        open.set(id, abort);
        const asked = (async () => await client.requestPermission({ sessionId, ...params }))();
        asked.catch(() => undefined);
        try {
            return await Promise.race([asked, aborted]);
        } finally {
            open.delete(id);
        }
    }

    /** Answer Kimi even when the client failed, so its interaction does not stay pending. */
    async function settle(
        id: string,
        fallback: unknown,
        params: Omit<acp.RequestPermissionRequest, "sessionId">,
    ): Promise<acp.RequestPermissionResponse | undefined> {
        try {
            return await request(id, params);
        } catch (error) {
            await answer(id, fallback).catch(() => undefined);
            throw error;
        }
    }

    async function approve(id: string, frame: Json): Promise<void> {
        const { tool_name: tool, action } = frame["request"] as Json;
        const response = await settle(
            id,
            { kind: "approval", decision: "cancelled" },
            {
                toolCall: { toolCallId: frame["tool_call_id"], title: action ?? tool },
                options: OPTIONS,
            },
        );
        if (response === undefined) return;
        const { outcome } = response;
        const choice = outcome.outcome === "selected" ? outcome.optionId : undefined;
        const decision =
            outcome.outcome === "cancelled"
                ? "cancelled"
                : choice === "reject_once"
                  ? "rejected"
                  : "approved";
        await answer(id, {
            kind: "approval",
            decision,
            ...(choice === "allow_always" ? { scope: "session" } : {}),
        });
    }

    async function ask(id: string, frame: Json): Promise<void> {
        const questions = (frame["request"] as Json)["questions"] as Json[];
        const [only] = questions;
        if (
            questions.length !== 1 ||
            only!["multi_select"] === true ||
            (only!["options"] as Json[]).length === 0
        ) {
            return await answer(id, { kind: "question", dismissed: true });
        }
        const options = only!["options"] as Json[];
        const response = await settle(
            id,
            { kind: "question", dismissed: true },
            {
                toolCall: { toolCallId: frame["tool_call_id"], title: only!["question"] },
                options: options.map((o) => ({
                    optionId: o["id"],
                    name: o["label"],
                    kind: "allow_once",
                })),
            },
        );
        if (response === undefined) return;
        const { outcome } = response;
        await answer(
            id,
            outcome.outcome === "selected"
                ? {
                      kind: "question",
                      answers: { [only!["id"]]: { kind: "single", option_id: outcome.optionId } },
                  }
                : { kind: "question", dismissed: true },
        );
    }

    return {
        route(frame) {
            const owner = frame.session_id ?? (frame["session"] as Json | undefined)?.["id"];
            if (owner !== sessionId) return;
            // A sub-agent's output is not the main agent's; only its approvals must still be asked.
            const agent = frame["agent_id"];
            if (agent !== undefined && agent !== "main" && frame.type !== "interaction") return;
            const f = frame as Json;
            switch (frame.type) {
                case "item.started":
                    return item(f);
                case "item.updated":
                    return updated(f);
                case "item.ended":
                    return ended(f);
                case "item.delta":
                    return delta(f);
                case "interaction":
                    return interaction(f);
                case "context":
                    return emit({
                        sessionUpdate: "usage_update",
                        used: f["context_tokens"],
                        size: f["max_context_tokens"],
                    });
                case "todo":
                    return emit({
                        sessionUpdate: "plan",
                        entries: (f["items"] as Json[]).map((todo) => ({
                            content: todo["title"],
                            priority: "medium",
                            status: todo["status"] === "done" ? "completed" : todo["status"],
                        })),
                    });
                case "session": {
                    const next = f["session"]?.["title"];
                    if (typeof next === "string" && next !== title) {
                        title = next;
                        emit({ sessionUpdate: "session_info_update", title });
                    }
                    return;
                }
                case "notice":
                    if (f["level"] === "error") {
                        const detail = typeof f["detail"] === "string" ? `: ${f["detail"]}` : "";
                        text("agent_message_chunk", `${String(f["title"])}${detail}`);
                    }
                    return;
                default:
                    return;
            }
        },
        reset() {
            errors.length = 0;
        },
        async flush() {
            while (inflight.size > 0) await Promise.allSettled(inflight);
            if (errors.length > 0) throw errors.splice(0)[0];
        },
    };
}
