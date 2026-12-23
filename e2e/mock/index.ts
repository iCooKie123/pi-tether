import http from "node:http";
import crypto from "node:crypto";
import WebSocket from "ws";
import { loadOrCreateIdentity, privateKeyFromSeed } from "./identity.ts";
import { decodeCt, encodeCt, epkUrlSafeNoPad, roomIdForCwd, type Inner } from "./protocol.ts";
import { MOCK_PORT, RELAY_WS } from "../ports.ts";

/**
 * Fake Pi-extension for e2e. Speaks the real wire protocol (hello →
 * challenge → auth, then {peer, room, ct} envelopes) and drives scripted
 * behaviours ("scenarios") over a tiny HTTP control API.
 *
 * Control API (default http://127.0.0.1:3199, env MOCK_PORT):
 *   GET  /health              → {ok:true}
 *   GET  /state               → everything a test wants to assert on
 *   POST /reset               → clear recorded state
 *   POST /scenario {name,args}→ run/arm a scenario now
 *   POST /strict   {enabled}  → toggle unknown_peer rejection (mirrors the
 *                               real extension's peers.json gate,
 *                               pi-extension/src/index.ts ~1932)
 */

const identity = loadOrCreateIdentity();
const keyObject = privateKeyFromSeed(identity.seed);
const cwd = import.meta.dirname;
const roomId = roomIdForCwd(cwd);
const sessionName = "mock-agent";
const pubkeyStd = identity.pub.toString("base64");

interface ReceivedRecord {
  ts: number;
  peer: string;
  type: string;
  inner: Inner;
}

interface UiRequestRecord {
  id: string;
  method: string;
  title: string;
  answered: boolean;
  /** Full wire frame — re-emitted verbatim on session_sync (BUG B replay). */
  frame: Inner;
  /** replyTo of the user message that triggered the flow; the resumed
   *  post-answer stream targets it (mirrors the tool_result rewrite). */
  replyTo: string | null;
  /** Epoch ms after which reemitPendingUiRequests skips the frame — mirrors
   *  the extension's FLOW_TTL_MS expiry (only set via the ttl_ms scenario arg). */
  expiresAt: number | null;
}

/** Metadata for an image attached inline on a user_message. */
interface ImageRecord {
  mime: string;
  dataLen: number;
}

/** Short echo of a sent user message (image specs assert ordering on this). */
interface EchoMessage {
  role: "user";
  text: string;
  images: ImageRecord[];
}

const state = {
  appPeer: null as string | null,
  received: [] as ReceivedRecord[],
  images: [] as ImageRecord[],
  messages: [] as EchoMessage[],
  pushes: [] as Record<string, unknown>[],
  approvals: [] as { tool_call_id: string; decision: string }[],
  uiRequests: [] as UiRequestRecord[],
  uiResponses: [] as Inner[],
  cancels: [] as { id: string; target_id: string }[],
  modelSets: [] as { provider: string; model_id: string }[],
  pendingTool: null as { tool_call_id: string; tool: string } | null,
  armedHistory: false,
  strict: false,
  thinking: "low",
  allowedPeers: [] as string[],
  streaming: null as { inReplyTo: string; timer: NodeJS.Timeout } | null,
  lastUserId: null as string | null,
};

function record(peer: string, inner: Inner): void {
  state.received.push({ ts: Date.now(), peer, type: inner.type, inner });
  if (state.received.length > 200) state.received.splice(0, state.received.length - 200);
}

let ws: WebSocket | null = null;

function sendInner(inner: Inner): void {
  if (!ws || ws.readyState !== WebSocket.OPEN || state.appPeer === null) return;
  // The APP registers on room 'main' (ws_transport.dart hello room_id), and
  // the relay forwards to the exact (peer, room) pair — so address 'main'.
  // The relay rewrites `room` to the SENDER's room (the mock's roomId), which
  // is what the app demuxes on: the app's activeRoom is seeded to match.
  ws.send(JSON.stringify({ peer: state.appPeer, room: "main", ct: encodeCt(inner) }));
}

function stopStreaming(): void {
  if (state.streaming !== null) {
    clearInterval(state.streaming.timer);
    state.streaming = null;
  }
}

// ── Scenarios ─────────────────────────────────────────────────────────────

type ScenarioArgs = Record<string, unknown> | string;

function argString(args: ScenarioArgs, key: string, fallback: string): string {
  if (typeof args === "string") return fallback;
  const v = args[key];
  return typeof v === "string" ? v : fallback;
}

function argNumber(args: ScenarioArgs, key: string, fallback: number): number {
  if (typeof args === "string") return fallback;
  const v = args[key];
  return typeof v === "number" ? v : fallback;
}

function stream(chunks: string[], thinking: string[], replyTo: string, done: boolean, delayMs = 0): void {
  stopStreaming();
  let i = 0;
  const emit = (): void => {
    // One thinking delta per tick (index-aligned with chunks) so slow
    // scenarios can drip reasoning across the whole stream. A single-entry
    // thinking array still lands on tick 0 — same as the old behavior.
    if (i < thinking.length) {
      sendInner({ type: "thinking_chunk", in_reply_to: replyTo, delta: thinking[i] ?? "" });
    }
    if (i < chunks.length) {
      sendInner({ type: "agent_chunk", in_reply_to: replyTo, delta: chunks[i] ?? "" });
      i += 1;
    } else if (done) {
      clearInterval(timer);
      state.streaming = null;
      sendInner({ type: "agent_done", in_reply_to: replyTo, usage: { input_tokens: 1, output_tokens: 1 } });
    }
  };
  // Clamp mock-controlled delay (CodeQL: user-controlled timer duration).
  const timer = setInterval(emit, Math.min(Math.max(Number(delayMs) || 0, 0), 60_000));
  state.streaming = { inReplyTo: replyTo, timer };
  emit();
}

const scenarios: Record<string, (args: ScenarioArgs, replyTo: string | null) => void> = {
  echo_stream(args, replyTo) {
    const chunks = typeof args === "object" && Array.isArray(args["chunks"])
      ? (args["chunks"] as string[])
      : ["Hello", " from", " the", " mock."];
    // The real Pi gates thinking streaming on the level it was set to
    // (thinking_set); mirror that so the quick-actions toggle is testable.
    const thinking =
      state.thinking === "off"
        ? []
        : typeof args === "object" && Array.isArray(args["thinking"])
          ? (args["thinking"] as string[])
          : [];
    const withDone = typeof args === "object" ? args["with_done"] !== false : true;
    const to = (typeof args === "object" && typeof args["in_reply_to"] === "string"
      ? args["in_reply_to"]
      : replyTo) ?? "no-reply";
    stream(chunks, thinking, to, withDone);
  },
  tool_cycle(_args, replyTo) {
    const toolCallId = `tc-${Date.now()}`;
    state.pendingTool = { tool_call_id: toolCallId, tool: "bash" };
    sendInner({ type: "tool_request", tool_call_id: toolCallId, tool: "bash", args: { command: "echo hi" } });
    void replyTo;
  },
  ask_user_select(args, replyTo) {
    const id = `ui-${Date.now()}`;
    const frame: Inner = { type: "extension_ui_request", id, method: "select", title: "Pick one", options: ["alpha", "beta"] };
    state.uiRequests.push({ id, method: "select", title: "Pick one", answered: false, frame, replyTo, expiresAt: flowExpiry(args) });
    sendInner(frame);
  },
  ask_user_confirm(args, replyTo) {
    const id = `ui-${Date.now()}`;
    const frame: Inner = { type: "extension_ui_request", id, method: "confirm", title: "Confirm", message: "Are you sure?" };
    state.uiRequests.push({ id, method: "confirm", title: "Confirm", answered: false, frame, replyTo, expiresAt: flowExpiry(args) });
    sendInner(frame);
  },
  ask_user_notify(_args, _replyTo) {
    sendInner({ type: "extension_ui_request", id: `ui-${Date.now()}`, method: "notify", message: "FYI", notify_type: "info" });
  },
  history(_args, _replyTo) {
    state.armedHistory = true;
  },
  models(_args, _replyTo) {
    // list_models is answered by default behaviour; scenario is a no-op marker.
  },
  cancel_then_done(_args, replyTo) {
    const to = replyTo ?? "no-reply";
    sendInner({ type: "agent_chunk", in_reply_to: to, delta: "working… " });
    setTimeout(() => {
      sendInner({ type: "cancelled", in_reply_to: to, target_id: to });
      sendInner({ type: "agent_done", in_reply_to: to });
    }, 200);
  },
  error_frame(_args, replyTo) {
    sendInner({ type: "error", in_reply_to: replyTo ?? undefined, code: "internal_error", message: "mock boom" });
  },
  delayed_stream(args, replyTo) {
    const delayMs = argNumber(args, "delay_ms", 400);
    const chunks = ["t", "i", "c", "k", " "];
    stream(chunks, [], replyTo ?? "no-reply", true, delayMs);
  },
  // BUG A regression: a long thinking stream that outlives a mid-stream app
  // flap (reload + chat reopen). Thinking words drip at ticks 0/14/18/22 of a
  // 24-tick stream (~10s at the default 400ms) so deltas keep arriving well
  // after the app has reconnected.
  slow_thinking(args, replyTo) {
    const delayMs = argNumber(args, "delay_ms", 400);
    const words: Record<number, string> = { 0: "slow ", 14: "late ", 18: "reasoning ", 22: "drip " };
    const thinking = Array.from({ length: 24 }, (_, i) => words[i] ?? "");
    const chunks = Array.from({ length: 24 }, () => "x ");
    const gated = state.thinking === "off" ? [] : thinking;
    stream(chunks, gated, replyTo ?? "no-reply", true, delayMs);
  },
};

/** TTL mirror: `ttl_ms` scenario arg → absolute expiry (clamped to the
 *  extension's 30-minute ceiling, CodeQL: mock-controlled duration). */
function flowExpiry(args: ScenarioArgs): number | null {
  if (typeof args !== "object") return null;
  const raw = args["ttl_ms"];
  if (typeof raw !== "number") return null;
  return Date.now() + Math.min(Math.max(raw, 0), 30 * 60 * 1000);
}

/** BUG B mirror: the real extension replays pending ask_user flows on
 *  session_sync (pi-extension/src/index.ts `_handleSessionSync` →
 *  `pendingRequests()`), so a question fired while the app was closed
 *  re-surfaces on reopen. Re-emit every UNANSWERED, UNEXPIRED request after
 *  the history frame. Idempotent by id: the reconnect's double-sync (see
 *  below) re-sends the SAME frame and the app replaces the open modal instead
 *  of stacking a second one. */
function reemitPendingUiRequests(): void {
  const now = Date.now();
  for (const r of state.uiRequests) {
    if (r.answered) continue;
    if (r.expiresAt !== null && now > r.expiresAt) continue; // TTL expired — mirror the bridge drop
    sendInner(r.frame);
  }
}

/** Parse `@scenario argz…` from a user message. Auto mode is always on. */
function runAutoScenario(text: string, replyTo: string): boolean {
  const m = /^@([a-z_]+)\s*/i.exec(text);
  if (!m || m[1] === undefined) return false;
  const fn = Object.hasOwn(scenarios, m[1]) ? scenarios[m[1]] : undefined;
  if (!fn) return false;
  const rest = text.slice(m[0].length).trim();
  let args: ScenarioArgs = rest;
  if (rest.startsWith("{")) {
    try {
      args = JSON.parse(rest) as Record<string, unknown>;
    } catch {
      args = rest;
    }
  }
  fn(args, replyTo);
  return true;
}

// ── Inbound dispatch ──────────────────────────────────────────────────────

function handleInner(peer: string, inner: Inner): void {
  record(peer, inner);
  if (state.strict && !state.allowedPeers.includes(peer)) {
    sendInner({ type: "error", code: "unknown_peer", message: "Peer not paired — re-scan QR" });
    return;
  }
  switch (inner.type) {
    case "user_message": {
      const id = typeof inner.id === "string" ? inner.id : "";
      const text = typeof inner.text === "string" ? inner.text : "";
      state.lastUserId = id;
      // Image-attach specs: record inline image metadata + a short echo.
      const rawImages = Array.isArray(inner["images"]) ? inner["images"] : [];
      const images: ImageRecord[] = [];
      for (const raw of rawImages) {
        if (raw === null || typeof raw !== "object") continue;
        const img = raw as Record<string, unknown>;
        const data = typeof img["data"] === "string" ? img["data"] : "";
        images.push({
          mime: typeof img["mime"] === "string" ? img["mime"] : "",
          dataLen: Buffer.from(data, "base64").length,
        });
      }
      if (images.length > 0) {
        state.images.push(...images);
        state.messages.push({ role: "user", text, images });
      }
      // Source-of-truth echo (pi-extension/src/protocol/types.ts ServerMessage
      // `user_message`): the app renders sent messages from this echo.
      sendInner({ type: "user_message", id, text });
      if (runAutoScenario(text, id)) return;
      // Default: a tiny canned stream so plain chat works without a scenario.
      stream(["Hi! I am the ", sessionName, " mock."], [], id, true);
      return;
    }
    case "ping":
      sendInner({ type: "pong", in_reply_to: typeof inner.id === "string" ? inner.id : "" });
      return;
    case "session_sync": {
      // Sticky until reset: the reconnect fires session_sync twice (online
      // edge + chat activate at chat_viewmodel.dart:185); the first arrives
      // before any chat viewmodel listens and is dropped.
      if (state.armedHistory) {
        const now = Date.now();
        sendInner({
          type: "session_history",
          in_reply_to: typeof inner.id === "string" ? inner.id : "",
          session_started_at: now - 60_000,
          eos: true,
          truncated: false,
          events: [
            { ts: now - 50_000, type: "user_input", id: "h-user-1", text: "remember the sea" },
            { ts: now - 45_000, type: "thinking", in_reply_to: "h-user-1", text: "The sea is blue and vast." },
            { ts: now - 40_000, type: "agent_message", in_reply_to: "h-user-1", text: "The sea is blue." },
          ],
        });
        reemitPendingUiRequests();
        return;
      }
      sendInner({
        type: "session_history",
        in_reply_to: typeof inner.id === "string" ? inner.id : "",
        session_started_at: Date.now(),
        eos: true,
        truncated: false,
        events: [],
      });
      reemitPendingUiRequests();
      return;
    }
    case "list_models":
      sendInner({
        type: "models_list",
        in_reply_to: typeof inner.id === "string" ? inner.id : "",
        models: [
          { id: "mock-one", name: "Mock One", provider: "mock", reasoning: true, context_window: 128_000, vision: true },
          { id: "mock-two", name: "Mock Two", provider: "mock", reasoning: false, context_window: 64_000, vision: false },
        ],
        current: { id: "mock-one", name: "Mock One", provider: "mock", reasoning: true, context_window: 128_000, vision: true },
      });
      return;
    case "approve_tool": {
      const toolCallId = typeof inner.tool_call_id === "string" ? inner.tool_call_id : "";
      const decision = typeof inner.decision === "string" ? inner.decision : "allow";
      state.approvals.push({ tool_call_id: toolCallId, decision });
      if (state.pendingTool?.tool_call_id === toolCallId) {
        state.pendingTool = null;
        sendInner(decision === "allow"
          ? { type: "tool_result", tool_call_id: toolCallId, result: "hi" }
          : { type: "tool_result", tool_call_id: toolCallId, error: "denied" });
      }
      return;
    }
    case "extension_ui_response": {
      state.uiResponses.push(inner);
      const id = typeof inner.id === "string" ? inner.id : "";
      const req = state.uiRequests.find((r) => r.id === id);
      if (req) {
        req.answered = true;
        // Agent resumes: mirror the real bridge rewriting the tool result —
        // once NO unanswered flow remains, stream a short continuation back to
        // the message that triggered the question.
        if (req.replyTo !== null && state.uiRequests.every((r) => r.answered)) {
          stream([`Answer received for ${req.id}.`], [], req.replyTo, true);
        }
      }
      return;
    }
    case "cancel": {
      const id = typeof inner.id === "string" ? inner.id : "";
      const targetId = typeof inner.target_id === "string" ? inner.target_id : "";
      state.cancels.push({ id, target_id: targetId });
      if (state.streaming !== null && (state.streaming.inReplyTo === targetId || targetId === "working")) {
        const to = state.streaming.inReplyTo;
        stopStreaming();
        sendInner({ type: "cancelled", in_reply_to: to, target_id: targetId });
        sendInner({ type: "agent_done", in_reply_to: to });
      }
      return;
    }
    case "model_set":
      state.modelSets.push({
        provider: typeof inner.provider === "string" ? inner.provider : "",
        model_id: typeof inner.model_id === "string" ? inner.model_id : "",
      });
      sendInner({ type: "action_ok", in_reply_to: typeof inner.id === "string" ? inner.id : "", action: "model_set" });
      return;
    case "thinking_set":
      state.thinking = typeof inner.level === "string" ? inner.level : "low";
      sendInner({ type: "action_ok", in_reply_to: typeof inner.id === "string" ? inner.id : "", action: inner.type });
      return;
    case "session_new":
    case "session_compact":
      sendInner({ type: "action_ok", in_reply_to: typeof inner.id === "string" ? inner.id : "", action: inner.type });
      return;
    default:
      // Unknown app messages are recorded, never crash.
      return;
  }
}

// ── Relay connection ──────────────────────────────────────────────────────

function connect(): void {
  const socket = new WebSocket(RELAY_WS);
  ws = socket;
  socket.on("open", () => {
    socket.send(JSON.stringify({
      type: "hello",
      pubkey: pubkeyStd,
      room_id: roomId,
      room_meta: { name: sessionName, cwd, model: "mock-model" },
    }));
  });
  socket.on("message", (raw) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (frame["type"] === "challenge" && typeof frame["nonce"] === "string") {
      const nonce = Buffer.from(frame["nonce"], "base64");
      const sig = crypto.sign(null, nonce, keyObject).toString("base64");
      socket.send(JSON.stringify({ type: "auth", sig }));
      return;
    }
    // Outer envelope → inner message.
    const ct = frame["ct"];
    const peer = frame["peer"];
    if (typeof ct === "string" && typeof peer === "string") {
      state.appPeer = peer;
      const inner = decodeCt(ct);
      if (inner !== null) handleInner(peer, inner);
    }
  });
  socket.on("close", () => {
    ws = null;
    setTimeout(connect, 1000);
  });
  socket.on("error", () => {
    /* close handler retries */
  });
}

// ── HTTP control server ───────────────────────────────────────────────────

function json(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
    req.on("end", () => {
      try {
        resolve(JSON.parse(buf) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}

const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  if (req.method === "GET" && url === "/health") {
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url === "/state") {
    json(res, 200, {
      pubkey: pubkeyStd,
      epkUrlSafe: epkUrlSafeNoPad(identity.pub),
      roomId,
      sessionName,
      cwd,
      appConnected: state.appPeer !== null,
      appPeer: state.appPeer,
      received: state.received,
      images: state.images,
      messages: state.messages,
      pushes: state.pushes,
      approvals: state.approvals,
      uiRequests: state.uiRequests,
      uiResponses: state.uiResponses,
      cancels: state.cancels,
      modelSets: state.modelSets,
      pendingTool: state.pendingTool,
      armedHistory: state.armedHistory,
      strict: state.strict,
      streaming: state.streaming?.inReplyTo ?? null,
      lastUserId: state.lastUserId,
    });
    return;
  }
  if (req.method === "POST" && url === "/reset") {
    stopStreaming();
    // Clear the app peer too: a fresh test context mints a NEW owner key,
    // and a stale appPeer would make waitAppConnected pass before the new
    // app has even booted.
    state.appPeer = null;
    state.received = [];
    state.images = [];
    state.messages = [];
    state.pushes = [];
    state.approvals = [];
    state.uiRequests = [];
    state.uiResponses = [];
    state.cancels = [];
    state.modelSets = [];
    state.pendingTool = null;
    state.armedHistory = false;
    state.thinking = "low";
    state.lastUserId = null;
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url === "/push") {
    // Override-mode web-push target: the relay POSTs the plain notification
    // JSON here; record it so push specs can assert delivery.
    void readBody(req).then((b) => {
      state.pushes.push(b);
      json(res, 200, { ok: true });
    });
    return;
  }
  if (req.method === "POST" && url === "/strict") {
    void readBody(req).then((b) => {
      state.strict = b["enabled"] === true;
      json(res, 200, { ok: true, strict: state.strict });
    });
    return;
  }
  if (req.method === "POST" && url === "/scenario") {
    void readBody(req).then((b) => {
      const name = typeof b["name"] === "string" ? b["name"] : "";
      const fn = Object.hasOwn(scenarios, name) ? scenarios[name] : undefined;
      if (!fn) {
        json(res, 404, { ok: false, error: `unknown scenario: ${name}` });
        return;
      }
      const args = (b["args"] ?? "") as ScenarioArgs;
      fn(args, state.lastUserId);
      json(res, 200, { ok: true });
    });
    return;
  }
  json(res, 404, { ok: false, error: "not found" });
});

server.listen(MOCK_PORT, "127.0.0.1", () => {
  console.log(`[mock] control http://127.0.0.1:${MOCK_PORT} room=${roomId} epk=${epkUrlSafeNoPad(identity.pub)}`);
  connect();
});

process.on("SIGINT", () => { stopStreaming(); server.close(); process.exit(0); });
process.on("SIGTERM", () => { stopStreaming(); server.close(); process.exit(0); });

