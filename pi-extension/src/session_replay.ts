/**
 * Session-sync replay machinery — extracted verbatim from index.ts
 * (branch refactor/extract-commands-session, part 3 of 3).
 *
 * Owns the `session_sync` receive handler and its replay helpers: the
 * mirror-window clamp (`_getSyncLimit`), thinking-capability tracking,
 * pending ask_user flow replay, the `session_new` reset fan-out, tool-arg
 * enrichment (edit hunks), content/result stringification, image-block
 * extraction, thinking truncation, and the AgentMessage → SessionHistoryEvent
 * history mapper. The pi.on/peer-message dispatch glue (`routeClientMessage`
 * and friends) stays in index.ts.
 *
 * index-internal state (session clock, last ctx, UI/headless bridges) is
 * injected via initSessionReplay() — this module never imports index.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtensionUiBridge } from "./extension_ui_bridge.js";
import type { HeadlessAskBridge } from "./headless_ask_bridge.js";
import {
  _resetQueuedItems,
  _sendQueuedState,
  getMessageBuffer,
  resetMessageBuffer,
  resetSteerState,
  type BufferMsg,
} from "./queue_state.js";
import { _getSyncLimit } from "./session_settings.js";
import { _activePeers, _broadcastToActive, _thinkingCapablePeers } from "./peer_lifecycle.js";
import type { ClientMessage, SessionHistoryEvent, WireImage } from "./protocol/types.js";
import type { PlainPeerChannel } from "./transport/peer_channel.js";

/** index.ts-owned state/helpers the replay code reads/writes. Injected once at wiring. */
export type SessionReplayDeps = {
  /** `_sessionStartedAt` — null renders the empty-history early return. */
  getSessionStartedAt: () => number | null;
  setSessionStartedAt: (ts: number) => void;
  getLastCtx: () => Pick<ExtensionContext, "ui" | "abort" | "cwd"> | null;
  getExtensionUiBridge: () => ExtensionUiBridge | null;
  getHeadlessAskBridge: () => HeadlessAskBridge | null;
};

let _deps: SessionReplayDeps | null = null;

export function initSessionReplay(deps: SessionReplayDeps): void {
  _deps = deps;
}

function deps(): SessionReplayDeps {
  if (!_deps) throw new Error("session_replay: initSessionReplay() not called");
  return _deps;
}

// ── session_sync handler + helpers ────────────────────────────────────────────

/**
 * `session_sync` is a per-sender query: the owner asking gets the reply,
 * not the whole broadcast. Otherwise a session_sync from owner A would
 * also dump history to owner B's wire — duplicate traffic + the wrong
 * `in_reply_to`.
 */
export function _handleSessionSync(
  sender: PlainPeerChannel,
  msg: Extract<ClientMessage, { type: "session_sync" }>,
): void {
  _sendQueuedState(sender);
  // Plan/73: learn thinking capability on arrival (before the empty-session
  // early return — declaring still activates even with no history yet).
  const senderId = _peerIdForChannel(sender);
  const sessionStartedAt = deps().getSessionStartedAt();
  // Plan/73 review item 2: capability tracks the LATEST sync, not the first
  // one — a sync without `thinking: true` removes the peer from the set.
  if (senderId !== null) {
    if (msg.thinking === true) _thinkingCapablePeers.add(senderId);
    else _thinkingCapablePeers.delete(senderId);
  }
  if (sessionStartedAt === null) {
    sender.send({
      type: "session_history",
      in_reply_to: msg.id,
      session_started_at: 0,
      events: [],
      eos: true,
      truncated: false,
    });
    return;
  }

  // Mirror semantics: always return the last N events. App SUBSTITUTES its
  // local cache with this response — no delta/since_ts logic.
  const serverLimit = _getSyncLimit();
  const requested = msg.limit ?? serverLimit;
  const effectiveLimit = Math.min(requested, serverLimit);  // server clamps

  // Plan/73: thinking events replay only for this sender if it declared the
  // capability (in this sync or an earlier one).
  const allEvents = _mapAgentMessagesToEvents(
    getMessageBuffer(),
    senderId !== null && _thinkingCapablePeers.has(senderId),
  );
  const slice = effectiveLimit > 0 ? allEvents.slice(-effectiveLimit) : [];
  const truncated = allEvents.length > effectiveLimit;

  sender.send({
    type: "session_history",
    in_reply_to: msg.id,
    session_started_at: sessionStartedAt,
    events: slice,
    eos: true,
    truncated,
  });

  // Plan/57 — replay ask_user flows still awaiting an answer. The bridge
  // broadcasts `started` once; a peer that connects afterwards would otherwise
  // see the tool call as plain history text while the desktop stays blocked on
  // the TUI dialog (reproduced: close the app, fire ask_user, reopen → no
  // sheet). Sent AFTER the history so the modal opens over a synced chat, and
  // per-sender like the rest of this handler — a sync from owner A must not
  // pop a modal on owner B. Flows past FLOW_TTL_MS are already gone from the
  // bridge, so an abandoned flow is never resurrected. Replaying also
  // RE-ARMS each flow's TTL clock: an owner away past the TTL still gets
  // the live question, and expiry counts from the last replay.
  const uiBridge = deps().getExtensionUiBridge();
  const uiPending = uiBridge?.pendingRequests() ?? [];
  for (const req of uiPending) {
    sender.send(req);
  }
  if (uiPending.length > 0) uiBridge?.rearmPendingTtl();
  // Same hole, headless (daemon/RPC) mode: the headless bridge registers the
  // flow even with zero peers attached (its broadcast is a no-op then), so a
  // question fired while the app was closed replays here on reopen. Same
  // per-sender, after-history ordering and TTL guarantee as above.
  const headlessBridge = deps().getHeadlessAskBridge();
  const headlessPending = headlessBridge?.pendingRequests() ?? [];
  for (const req of headlessPending) {
    sender.send(req);
  }
  if (headlessPending.length > 0) headlessBridge?.rearmPendingTtl();
}

/**
 * Resets the Pi-side session view after a SUCCESSFUL `session_new`. The app's
 * New Session clears its local store on `action_ok`, but that alone isn't
 * durable: `_messageBuffer` (which answers `session_sync`) is append-only and
 * `_sessionStartedAt` is stamped once, so a later reconnect/restart would
 * replay the OLD history. We clear the buffer, restamp the clock, and
 * broadcast an EMPTY `session_history` — the exact shape `_handleSessionSync`
 * sends, just with `events: []` — so every attached owner drops the stale
 * conversation. The app's `_applyHistory` substitutes its cache wholesale, so
 * no new app-side code is needed.
 *
 * Unlike a per-request session_history reply (which must go to the sender
 * channel only — see `_broadcastToActive`), this is an intentional fan-out:
 * a new session is global state, so every owner must see the reset.
 */
export function _resetSessionForNew(inReplyTo: string): void {
  resetMessageBuffer();
  resetSteerState();
  _resetQueuedItems({ broadcast: true });
  const startedAt = Date.now();
  deps().setSessionStartedAt(startedAt);
  _broadcastToActive({
    type: "session_history",
    in_reply_to: inReplyTo,
    session_started_at: startedAt,
    events: [],
    eos: true,
    truncated: false,
  });
}

type ToolArgs = Record<string, unknown>;
type DiffLine =
  | { kind: "context"; oldLine?: number; newLine?: number; text: string }
  | { kind: "remove"; oldLine?: number; text: string }
  | { kind: "add"; newLine?: number; text: string }
  | { kind: "ellipsis" };

export function _enrichToolArgs(tool: string, args: unknown): ToolArgs {
  if (!args || typeof args !== "object") return {};
  const base = args as ToolArgs;

  switch (tool.toLowerCase()) {
    case "edit":
      return _enrichEditToolArgs(base);
    default:
      return base;
  }
}

function _enrichEditToolArgs(base: ToolArgs): ToolArgs {
  const filePath = _stringArg(base, ["path", "file_path"]);
  const rawEdits = base["edits"];
  const edits = Array.isArray(rawEdits) ? rawEdits : [base];
  const text = _readToolFile(filePath);
  const hunks: { lines: DiffLine[] }[] = [];
  let searchFrom = 0;
  for (const rawEdit of edits) {
    if (!rawEdit || typeof rawEdit !== "object") continue;
    const edit = rawEdit as ToolArgs;
    const oldText = _stringArg(edit, ["oldText", "old_text", "old_string", "oldString"]);
    const newText = _stringArg(edit, ["newText", "new_text", "new_string", "newString"]);
    if (!oldText && !newText) continue;

    const matchAt = oldText && text !== null ? text.indexOf(oldText, searchFrom) : -1;
    const fallbackAt = oldText && matchAt < 0 && text !== null ? text.indexOf(oldText) : matchAt;
    const startOffset = fallbackAt >= 0 ? fallbackAt : searchFrom;
    if (text === null) continue;
    const hunk = _buildEditHunk(text, startOffset, oldText, newText);
    if (hunk.length > 0) hunks.push({ lines: hunk });
    searchFrom = startOffset + Math.max(oldText.length, 1);
  }

  return hunks.length === 0 ? base : { ...base, hunks };
}

function _readToolFile(filePath: string): string | null {
  if (!filePath) return null;
  const lastCtx = deps().getLastCtx();
  const cwd = lastCtx && "cwd" in lastCtx ? lastCtx.cwd : process.cwd();
  const homePath = filePath.startsWith("~/") && process.env.HOME
    ? resolve(process.env.HOME, filePath.slice(2))
    : null;
  const candidates = [filePath, resolve(cwd, filePath), resolve(process.cwd(), filePath), homePath]
    .filter((p): p is string => typeof p === "string");
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
      // try next candidate
    }
  }
  return null;
}


function _buildEditHunk(
  fileText: string,
  startOffset: number,
  oldText: string,
  newText: string,
): DiffLine[] {
  const context = 4;
  const fileLines = fileText.split("\n");
  const oldLines = _splitPreviewLines(oldText);
  const newLines = _splitPreviewLines(newText);
  const oldStart = _lineNumberAt(fileText, startOffset);
  const newStart = oldStart;
  const startIndex = oldStart - 1;
  const beforeStart = Math.max(0, startIndex - context);
  const afterStart = startIndex + oldLines.length;
  const afterEnd = Math.min(fileLines.length, afterStart + context);
  const out: DiffLine[] = [];

  if (beforeStart > 0) out.push({ kind: "ellipsis" });
  for (let i = beforeStart; i < startIndex; i++) {
    out.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: fileLines[i] ?? "" });
  }
  let commonPrefix = 0;
  while (
    commonPrefix < oldLines.length &&
    commonPrefix < newLines.length &&
    oldLines[commonPrefix] === newLines[commonPrefix]
  ) {
    commonPrefix++;
  }

  let commonSuffix = 0;
  while (
    commonSuffix < oldLines.length - commonPrefix &&
    commonSuffix < newLines.length - commonPrefix &&
    oldLines[oldLines.length - 1 - commonSuffix] === newLines[newLines.length - 1 - commonSuffix]
  ) {
    commonSuffix++;
  }

  for (let i = 0; i < commonPrefix; i++) {
    out.push({ kind: "context", oldLine: oldStart + i, newLine: newStart + i, text: oldLines[i] ?? "" });
  }
  for (let i = commonPrefix; i < oldLines.length - commonSuffix; i++) {
    out.push({ kind: "remove", oldLine: oldStart + i, text: oldLines[i] ?? "" });
  }
  for (let i = commonPrefix; i < newLines.length - commonSuffix; i++) {
    out.push({ kind: "add", newLine: newStart + i, text: newLines[i] ?? "" });
  }
  for (let i = oldLines.length - commonSuffix; i < oldLines.length; i++) {
    const newLine = newStart + newLines.length - (oldLines.length - i);
    out.push({ kind: "context", oldLine: oldStart + i, newLine, text: oldLines[i] ?? "" });
  }
  for (let i = afterStart; i < afterEnd; i++) {
    const newLine = newStart + newLines.length + (i - afterStart);
    out.push({ kind: "context", oldLine: i + 1, newLine, text: fileLines[i] ?? "" });
  }
  if (afterEnd < fileLines.length) out.push({ kind: "ellipsis" });
  return out;
}

function _lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < Math.max(0, offset); i++) if (text[i] === "\n") line++;
  return line;
}

function _splitPreviewLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function _stringArg(args: ToolArgs, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") return value;
  }
  return "";
}

/**
 * Plan/73: reverse-lookup the appPeerId key of a sender channel in
 * `_activePeers` (senders are keyed by peer id there; the channel itself
 * keeps its remotePeerId private).
 */
function _peerIdForChannel(channel: PlainPeerChannel): string | null {
  for (const [id, ch] of _activePeers) if (ch === channel) return id;
  return null;
}

export function _stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (!c || typeof c !== "object") return "";
      const block = c as { type?: string; text?: unknown };
      return block.type === "text" ? String(block.text ?? "") : "";
    })
    .join("");
}

/**
 * Stringify a tool result consistently for BOTH the live `tool_execution_end`
 * broadcast AND the history mapper, so the app shows the same text live and on
 * re-sync. The SDK's `ToolExecutionEndEvent.result` is `any` — usually a
 * content-array of `{type:"text"}` blocks; `String()` on that yields the
 * "[object Object]" bug. Rules: string → as-is; content-array → join its text
 * (same as `_stringifyContent`); any other object → readable JSON; other
 * primitives → `String()`; null/undefined → "". Never "[object Object]".
 */
export function _stringifyToolResult(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return _stringifyContent(value);
  if (value !== null && typeof value === "object") {
    // The LIVE `tool_execution_end` result is a WRAPPER object
    // `{ content: [{type:"text",...}], details:{} }` — not the bare
    // content-array the history path (`m.content`) carries. Unwrap `content`
    // (or a plain `text`) so live == re-sync; JSON is only the last fallback.
    const obj = value as { content?: unknown; text?: unknown };
    if (Array.isArray(obj.content)) return _stringifyContent(obj.content);
    if (typeof obj.text === "string") return obj.text;
    try { return JSON.stringify(value); } catch { return ""; }
  }
  return value === null || value === undefined ? "" : String(value);
}

/**
 * Plan/30: extract `ImageContent` blocks ({type:"image", data, mimeType}) from
 * an SDK message's content and map them to the wire shape (`mimeType` → `mime`).
 * Used by the history mapper so a re-synced image bubble keeps its bytes —
 * `_stringifyContent` only pulls text and would otherwise drop the image.
 */
function _imagesFromContent(content: unknown): WireImage[] {
  if (!Array.isArray(content)) return [];
  const out: WireImage[] = [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    const block = c as { type?: string; data?: unknown; mimeType?: unknown };
    if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      out.push({ data: block.data, mime: block.mimeType });
    }
  }
  return out;
}

/**
 * Plan/73 clamp: thinking text is capped per event so a `session_history`
 * frame stays under the relay's 4 MiB cap (reasoning can run to hundreds of
 * KB per turn). Suffix marks the truncation for the app.
 */
const THINKING_MAX_CHARS = 16 * 1024;

function _truncateThinking(text: string): string {
  return text.length > THINKING_MAX_CHARS
    ? text.slice(0, THINKING_MAX_CHARS) + "… (truncated)"
    : text;
}

/**
 * Maps SDK AgentMessage[] (UserMessage / AssistantMessage / ToolResultMessage)
 * into the flat SessionHistoryEvent[] shape consumed by the app.
 *
 * Caveats (see report): in_reply_to of agent_message is the *last* user_input
 * id seen in a linear scan — fine for typical conversational flow but not
 * a perfect reconstruction of multi-turn ordering when tools interleave.
 * Stable id for user_input is `sync_<timestamp>`.
 */
export function _mapAgentMessagesToEvents(
  messages: BufferMsg[],
  includeThinking = false,
): SessionHistoryEvent[] {
  const events: SessionHistoryEvent[] = [];
  let lastUserId: string | null = null;

  for (const m of messages) {
    const ts = typeof m.timestamp === "number" ? m.timestamp : 0;

    if (m.role === "compaction") {
      // Plan/32: re-render the compaction notice on history re-sync.
      events.push({
        ts,
        type: "compaction",
        summary: typeof m.content === "string" ? m.content : "",
        tokens_before: typeof m.tokensBefore === "number" ? m.tokensBefore : 0,
      });
    } else if (m.role === "user") {
      const id = `sync_${ts}`;
      lastUserId = id;
      // Plan/30: keep any image blocks so a re-sync rebuilds the bubble. The
      // bytes are already in _messageBuffer; only attach `images` when present
      // so the text-only path stays byte-identical (no `images` key).
      const images = _imagesFromContent(m.content);
      const ev: SessionHistoryEvent = {
        ts,
        type: "user_input",
        id,
        text: _stringifyContent(m.content),
      };
      if (images.length > 0) ev.images = images;
      events.push(ev);
    } else if (m.role === "assistant") {
      const content = Array.isArray(m.content) ? m.content : [];
      const usage = m.usage
        ? { input_tokens: m.usage.input ?? 0, output_tokens: m.usage.output ?? 0 }
        : undefined;
      for (const raw of content) {
        if (!raw || typeof raw !== "object") continue;
        const block = raw as { type?: string; text?: unknown; thinking?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
        if (includeThinking && block.type === "thinking") {
          // Plan/73: SDK ThinkingContent carries `thinking: string`. Emitted
          // before the agent_message text of the same message (SDK content-array
          // order puts thinking first) with the same `in_reply_to`.
          const text = _truncateThinking(String(block.thinking ?? ""));
          if (!text) continue;
          events.push({
            ts,
            type: "thinking",
            in_reply_to: lastUserId ?? `sync_${ts}`,
            text,
          });
        } else if (block.type === "text") {
          const text = String(block.text ?? "");
          if (!text) continue;
          const ev: SessionHistoryEvent = {
            ts,
            type: "agent_message",
            in_reply_to: lastUserId ?? `sync_${ts}`,
            text,
            ...(usage ? { usage } : {}),
          };
          events.push(ev);
        } else if (block.type === "toolCall") {
          events.push({
            ts,
            type: "tool_request",
            tool_call_id: String(block.id ?? ""),
            tool: String(block.name ?? ""),
            args: (block.arguments as Record<string, unknown>) ?? {},
          });
        }
      }
    } else if (m.role === "toolResult") {
      // Same helper as the live `tool_execution_end` broadcast → live == re-sync.
      const text = _stringifyToolResult(m.content);
      const tcid = String(m.toolCallId ?? "");
      events.push(
        m.isError
          ? { ts, type: "tool_result", tool_call_id: tcid, error: text }
          : { ts, type: "tool_result", tool_call_id: tcid, result: text },
      );
    }
  }

  return events;
}
