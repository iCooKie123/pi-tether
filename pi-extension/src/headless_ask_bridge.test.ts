import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHeadlessAskBridge } from "./headless_ask_bridge.js";
import { FLOW_TTL_MS } from "./extension_ui_bridge.js";
import type { ServerMessage } from "./protocol/types.js";

// ── Fakes ───────────────────────────────────────────────────────────────────
type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  return {
    on(name: string, cb: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(cb);
      handlers.set(name, list);
      return () => {
        const l = handlers.get(name);
        if (l) l.splice(l.indexOf(cb), 1);
      };
    },
    fire(name: string, event: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
      let out: unknown;
      for (const cb of handlers.get(name) ?? []) out = cb(event, ctx);
      return out;
    },
    async fireAwait(name: string, event: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
      for (const cb of handlers.get(name) ?? []) await cb(event, ctx);
    },
  };
}

const QUESTIONS = [
  {
    id: "color",
    label: "Color",
    prompt: "Which color?",
    type: "single",
    options: [
      { value: "red", label: "Red" },
      { value: "blue", label: "Blue" },
    ],
  },
];

function askEvent(overrides: Record<string, unknown> = {}) {
  return { toolName: "ask_user", toolCallId: "tc_1", input: { questions: QUESTIONS }, ...overrides };
}

function setup() {
  const pi = fakePi();
  const sent: ServerMessage[] = [];
  const bridge = createHeadlessAskBridge(
    pi as unknown as ExtensionAPI,
    (m) => sent.push(m),
  );
  return { pi, sent, bridge };
}

describe("headless ask bridge", () => {
  it("surfaces ask_user in non-TUI mode and rewrites the result with the app answer", async () => {
    const { pi, sent, bridge } = setup();
    const call = pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
    await Promise.resolve();
    expect(sent.length).toBe(1);
    const req = sent[0] as { id: string; method: string; ask?: { questions: unknown[]; flow_id: string } };
    expect(req.method).toBe("select");
    // parseQuestion normalizes (fills optional keys); compare the meaningful fields.
    const q = req.ask?.questions[0] as { id: string; prompt: string; options: { value: string }[] };
    expect(q.id).toBe("color");
    expect(q.options.map((o) => o.value)).toEqual(["red", "blue"]);
    expect(
      bridge?.respond({
        id: req.id,
        ask: { flow_id: req.ask!.flow_id, kind: "answer", mode: "submit", answers: { color: { values: ["red"] } } },
      } as never),
    ).toBe(true);
    await call;
    const result = pi.fire("tool_result", askEvent()) as { content: { type: string; text: string }[] } | undefined;
    expect(result?.content[0].text).toContain("color: red");
  });

  it("stays inert in TUI mode", async () => {
    const tui = setup();
    await tui.pi.fireAwait("tool_call", askEvent(), { mode: "tui" });
    expect(tui.sent.length).toBe(0);
    expect(tui.bridge?.pendingRequests()).toEqual([]);
  });

  // BUG B regression: the flow must register even with NO active peer — the
  // broadcast is a no-op, and session_sync replays it via pendingRequests()
  // when an owner reconnects. Abandonment still settles as "no answer".
  it("registers the flow with no active peer and settles(null) on abort", async () => {
    const { pi, sent, bridge } = setup();
    const ac = new AbortController();
    const call = pi.fireAwait("tool_call", askEvent(), {
      mode: "rpc",
      signal: ac.signal,
    });
    await Promise.resolve();
    expect(sent.length).toBe(1); // broadcast fired (no peers → no-op upstream)
    expect(bridge?.pendingRequests()).toHaveLength(1); // stays pending
    ac.abort();
    await call; // settled as null — agent unblocked
    expect(bridge?.pendingRequests()).toHaveLength(0);
    expect(pi.fire("tool_result", askEvent())).toBeUndefined(); // no rewrite
  });

  it("pendingRequests carries the requestForFlow shape incl. headless-<toolCallId> flowId", async () => {
    const { pi, bridge } = setup();
    const call = pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
    await Promise.resolve();
    const reqs = bridge?.pendingRequests() ?? [];
    expect(reqs).toHaveLength(1);
    const req = reqs[0] as {
      type: string;
      id: string;
      method: string;
      title: string;
      options: string[];
      ask: { flow_id: string; tool_call_id: string; source: string; questions: unknown[] };
    };
    expect(req.type).toBe("extension_ui_request");
    expect(req.id).toBe("headless-tc_1");
    expect(req.method).toBe("select");
    expect(req.options).toEqual(["Red", "Blue"]);
    expect(req.ask.flow_id).toBe("headless-tc_1");
    expect(req.ask.tool_call_id).toBe("tc_1");
    expect(req.ask.source).toBe("tool");
    expect(bridge?.respond({
      id: req.id,
      ask: { flow_id: req.ask.flow_id, kind: "answer", mode: "submit", answers: { color: { values: ["blue"] } } },
    } as never)).toBe(true);
    await call; // answering the REPLAYED request settles the original tool call
    const result = pi.fire("tool_result", askEvent()) as { content: { type: string; text: string }[] } | undefined;
    expect(result?.content[0].text).toContain("color: blue");
  });

  it("cancel resolves without rewriting the result", async () => {
    const { pi, sent, bridge } = setup();
    const call = pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
    await Promise.resolve();
    const id = (sent[0] as { id: string }).id;
    expect(bridge?.respond({ id, cancelled: true } as never)).toBe(true);
    await call;
    expect(pi.fire("tool_result", askEvent())).toBeUndefined();
  });

  it("respond returns false for unknown ids", () => {
    const { bridge } = setup();
    expect(bridge?.respond({ id: "nope" } as never)).toBe(false);
  });

  describe("flow TTL", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("rearmPendingTtl restarts the clock: flow survives past the original window", async () => {
      vi.useFakeTimers();
      const { pi, bridge } = setup();
      const call = pi.fireAwait("tool_call", askEvent(), { mode: "rpc" });
      await Promise.resolve();
      expect(bridge?.pendingRequests()).toHaveLength(1);

      // Owner away near the old 10-minute TTL; reconnect replays + re-arms.
      vi.advanceTimersByTime(29 * 60 * 1000);
      bridge?.pendingRequests();
      bridge?.rearmPendingTtl();

      // Past the ORIGINAL 10-minute window — still pending.
      vi.advanceTimersByTime(11 * 60 * 1000);
      expect(bridge?.pendingRequests()).toHaveLength(1);

      // Expires FLOW_TTL_MS after the LAST replay.
      vi.advanceTimersByTime(FLOW_TTL_MS + 1);
      await vi.waitFor(() => expect(bridge?.pendingRequests()).toHaveLength(0));
      expect(await call).toBeUndefined(); // settled as "no answer"
    });
  });
});