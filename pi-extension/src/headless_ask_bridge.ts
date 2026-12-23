// Headless (non-TUI) ask_user bridge.
//
// pi-ask gates its flow — and therefore every `@eko24ive/pi-ask:*` event the
// plan/57 bridge listens to — on `ctx.mode === "tui"`. In daemon/RPC mode the
// tool returns `nonInteractiveResponse` and the plan/57 bridge stays starved:
// the paired app never sees the question. This bridge mirrors the SAME wire
// contract from the SDK's `tool_call`/`tool_result` hooks instead: surface the
// question (built from the tool input, which carries the full pi-ask schema),
// await the app's answer, then rewrite the non-interactive tool result with it
// so the agent continues seamlessly.
//
// Inert when pi-ask isn't installed (no ask_user tool call ever fires) and
// skipped in TUI mode (plan/57's event-driven bridge owns the flow there).
//
// The flow registers EVEN WITH ZERO ACTIVE PEERS: broadcasting to nobody is a
// no-op, and `pendingRequests()` lets `session_sync` replay it to an owner
// that connects later — the common case is the question asked while the app
// is closed. TTL + ctx.signal abort settle it as "no answer" exactly as the
// old peer gate's immediate fallback did, just deferred instead of skipped.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  AskAnswerWire,
  AskQuestionWire,
  ExtensionUiResponseWire,
  ServerMessage,
} from "./protocol/types.js";
import {
  FLOW_TTL_MS,
  parseQuestionsArray,
  requestForFlow,
} from "./extension_ui_bridge.js";

type ParsedResponse =
  | { kind: "cancel" }
  | {
      kind: "answer";
      mode?: "submit" | "elaborate";
      answers: Record<string, AskAnswerWire>;
    };

interface PendingFlow {
  toolCallId: string;
  flowId: string;
  title: string | null;
  questions: AskQuestionWire[];
  settle: (parsed: ParsedResponse | null) => void;
  /** TTL timer handle — mutable so `rearmPendingTtl` can restart the clock. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface HeadlessAskBridge {
  /** Route an inbound `extension_ui_response` to a pending flow. True = consumed. */
  respond(msg: ExtensionUiResponseWire): boolean;
  /**
   * Requests for flows still awaiting an answer, for `session_sync` to replay
   * to a peer that connected after the flow opened (mirrors
   * ExtensionUiBridge.pendingRequests — same wire shape, same id routing).
   */
  pendingRequests(): ServerMessage[];
  /** Restart every pending flow's TTL clock — mirrors ExtensionUiBridge. */
  rearmPendingTtl(): void;
  /** Drop all subscriptions + state (best-effort teardown). */
  dispose(): void;
}

export function createHeadlessAskBridge(
  pi: ExtensionAPI,
  broadcast: (msg: ServerMessage) => void,
): HeadlessAskBridge | null {
  if (typeof pi.on !== "function") return null;

  // pi.on returns void (no unsubscribe), so a disposed bridge guards its
  // handlers with this flag instead — hosts re-run the factory per session.
  let disposed = false;

  // toolCallId → flow awaiting the app's answer.
  const pending = new Map<string, PendingFlow>();
  // toolCallId → answer received + receive time, held until the matching tool_result fires.
  const answered = new Map<string, { parsed: ParsedResponse; ts: number }>();

  pi.on("tool_call", async (event, ctx) => {
    if (disposed) return;
    if (event.toolName !== "ask_user") return;
    // Aborted/blocked ask_user calls never fire tool_result, so their
    // `answered` entry would linger; sweep expired ones on every new flow.
    const now = Date.now();
    for (const [id, rec] of answered) {
      if (now - rec.ts > FLOW_TTL_MS) answered.delete(id);
    }
    if (ctx.mode === "tui") return; // plan/57 event bridge owns the flow there
    const input = (event.input ?? {}) as Record<string, unknown>;
    const questions = parseQuestionsArray(input.questions);
    if (!questions) return;
    const flowId = `headless-${event.toolCallId}`;
    const title = typeof input.title === "string" ? input.title : null;
    const parsed = await new Promise<ParsedResponse | null>((resolve) => {
      let onAbort: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (r: ParsedResponse | null) => {
        clearTimeout(timer);
        pending.delete(event.toolCallId);
        if (onAbort && ctx.signal) ctx.signal.removeEventListener("abort", onAbort);
        resolve(r);
      };
      timer = setTimeout(() => settle(null), FLOW_TTL_MS);
      // Esc/abort during the flow must not leave the agent blocked for the
      // full TTL: settle as "no answer" and let pi-ask's fallback text stand.
      onAbort = () => settle(null);
      if (ctx.signal) {
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
      }
      pending.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        flowId,
        title,
        questions,
        settle,
        timer,
      });
      broadcast(
        requestForFlow({
          flowId,
          toolCallId: event.toolCallId,
          source: "tool",
          title,
          questions,
        }),
      );
    });
    if (parsed) answered.set(event.toolCallId, { parsed, ts: now });
    // undefined → pi-ask executes and returns its non-interactive text; the
    // tool_result handler below rewrites it when an answer arrived.
  });

  pi.on("tool_result", (event) => {
    if (disposed) return;
    if (event.toolName !== "ask_user") return;
    const rec = answered.get(event.toolCallId);
    answered.delete(event.toolCallId);
    const parsed = rec?.parsed;
    if (!parsed || parsed.kind === "cancel") return;
    const parts = Object.entries(parsed.answers).map(([qid, a]) => {
      const answer = a.values?.length
        ? a.values.join(", ")
        : (a.customText ?? "");
      return `${qid}: ${answer}`;
    });
    return {
      content: [
        {
          type: "text" as const,
          text: `User answered via the Pi Tether app: ${parts.join("; ") || "(empty answer)"}. Continue with these answers; do not re-ask.`,
        },
      ],
    };
  });

  return {
    // Insertion order = flow-open order, so a client replaying more than one
    // renders them oldest-first (same convention as the TUI bridge).
    pendingRequests: () =>
      [...pending.values()].map((p) =>
        requestForFlow({
          flowId: p.flowId,
          toolCallId: p.toolCallId,
          source: "tool",
          title: p.title,
          questions: p.questions,
        }),
      ),
    rearmPendingTtl() {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.timer = setTimeout(() => p.settle(null), FLOW_TTL_MS);
      }
    },
    respond(msg: ExtensionUiResponseWire): boolean {
      const ask = msg.ask;
      const flowId = ask?.flow_id ?? msg.id;
      let entry: PendingFlow | undefined;
      for (const p of pending.values()) {
        if (p.flowId === flowId) {
          entry = p;
          break;
        }
      }
      if (!entry) return false;
      if (!("cancelled" in msg) || msg.cancelled !== true) {
        if (ask?.kind === "cancel") {
          entry.settle({ kind: "cancel" });
          return true;
        }
        if (ask?.kind === "answer") {
          entry.settle({
            kind: "answer",
            mode: ask.mode,
            answers: ask.answers,
          });
          return true;
        }
        // Degraded path: label-only client — map the chosen label back to the
        // option value for the first question (same rule as the plan/57 bridge).
        const question = entry.questions[0];
        const label =
          "value" in msg && msg.value != null ? String(msg.value) : "";
        if (!question || !label) return false;
        const match = question.options.find((o) => o.label === label);
        entry.settle({
          kind: "answer",
          mode: "submit",
          answers: {
            [question.id]: match
              ? { values: [match.value] }
              : { customText: label },
          },
        });
        return true;
      }
      entry.settle({ kind: "cancel" });
      return true;
    },
    dispose() {
      disposed = true;
      for (const p of pending.values()) {
        p.settle(null);
      }
      pending.clear();
      answered.clear();
    },
  };
}