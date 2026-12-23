//! Web push notifications (self-hosted VAPID).
//!
//! When a routed frame's destination peer has stored browser subscriptions
//! (and no live relay connection), the relay sends a web-push to the owner's
//! browser. Subscription existence is the Pi-vs-app discriminator: only app
//! users subscribe from a browser.
//!
//! `PITETHER_PUSH_ENDPOINT_OVERRIDE=<url>` swaps the real RFC 8291 encrypted
//! send for a plain JSON POST to that url (deterministic local tests).

use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};

pub mod handler;
pub mod sender;
pub mod store;

use sender::PushSender;
use store::PushStore;

/// The notification payload shape the web client expects:
/// `{"title":"Pi Tether","body":"<line>","tag":"peer:<dest>:<kind>"}`.
/// The tag makes repeats of the SAME kind replace each other while distinct
/// kinds (or distinct messages within a kind) stack instead of clobbering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushPayload {
    pub title: String,
    pub body: String,
    pub tag: String,
}

impl PushPayload {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "title": self.title,
            "body": self.body,
            "tag": self.tag,
        })
    }
}

const DEFAULT_BODY: &str = "New activity from your Pi";
const MAX_BODY_CHARS: usize = 120;

/// One-line body text: strip newlines, truncate to 120 chars.
fn clean_text(text: &str) -> String {
    let collapsed = text.replace(['\n', '\r'], " ");
    collapsed.chars().take(MAX_BODY_CHARS).collect()
}

/// First non-empty question text from `questions[0]` (`question` or `prompt`).
fn first_question_text(frame: &serde_json::Value) -> Option<String> {
    let q = frame.get("questions")?.get(0)?;
    ["question", "prompt"]
        .iter()
        .filter_map(|k| q.get(*k).and_then(serde_json::Value::as_str))
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

/// Pure decision: map a routed frame's inner JSON `ct` (base64 of JSON) to a
/// push payload, or `None` when the frame type must not notify.
pub fn should_notify(dest_peer: &str, ct: &str) -> Option<PushPayload> {
    let decoded = B64.decode(ct).ok()?;
    // Undecodable base64 → no payload; but valid base64 that isn't JSON (or
    // has an unknown type) still notifies with the default body.
    let frame: serde_json::Value = serde_json::from_slice(&decoded).unwrap_or_default();
    let ct_name = frame.get("type").and_then(serde_json::Value::as_str).unwrap_or("");
    // Tag suffix: `ct` by default, but `agent_message`/`tool_result` use the
    // frame's own id when present so distinct messages/tool failures stack.
    let id = |key: &str| {
        frame
            .get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let suffix = match ct_name {
        "agent_message" => id("id").unwrap_or(ct_name),
        "tool_result" => id("toolCallId").or_else(|| id("tool_call_id")).unwrap_or(ct_name),
        _ => ct_name,
    };
    let tag = format!("peer:{dest_peer}:{suffix}");
    let body = match ct_name {
        "agent_message" | "user_input" => {
            let text = frame.get("text").and_then(serde_json::Value::as_str).unwrap_or("");
            let cleaned = clean_text(text);
            if cleaned.is_empty() {
                DEFAULT_BODY.to_string()
            } else if ct_name == "user_input" {
                // Truncate the "You: " line as a whole.
                let full = format!("You: {cleaned}");
                full.chars().take(MAX_BODY_CHARS).collect()
            } else {
                cleaned
            }
        }
        "tool_result" => {
            let name = id("name").unwrap_or("tool");
            if frame.get("is_error").and_then(serde_json::Value::as_bool) == Some(true) {
                let detail = ["error", "message"]
                    .iter()
                    .filter_map(|k| frame.get(*k).and_then(serde_json::Value::as_str))
                    .map(str::trim)
                    .find(|s| !s.is_empty())
                    .map(|s| s.chars().take(80).collect::<String>());
                match detail {
                    Some(d) => format!("Tool {name} failed: {d}"),
                    None => format!("Tool {name} failed"),
                }
            } else {
                format!("Tool {name} finished")
            }
        }
        "extension_ui_request" => match frame.get("method").and_then(serde_json::Value::as_str) {
            Some("select") | Some("confirm") => {
                let fallback = first_question_text(&frame);
                frame
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .filter(|t| !t.is_empty())
                    .or(fallback.as_deref())
                    .unwrap_or("Pi is asking you something")
                    .to_string()
            }
            _ => DEFAULT_BODY.to_string(),
        },
        "agent_done" => "Turn complete".to_string(),
        "thinking_chunk" | "agent_chunk" | "tool_request" => return None,
        _ => DEFAULT_BODY.to_string(),
    };
    Some(PushPayload {
        title: "Pi Tether".into(),
        body,
        tag,
    })
}

/// True when a send error means the subscription is dead: HTTP 404/410 from
/// the push service. Everything else — 403 (VAPID/auth), 5xx, transport —
/// keeps the stored row. Matches the `push service returned <status>: ...`
/// error shape from `sender::WebPushSender::send`.
fn is_dead_subscription(err: &str) -> bool {
    let code = err
        .strip_prefix("push service returned ")
        .and_then(|rest| {
            rest.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u16>()
                .ok()
        });
    matches!(code, Some(404) | Some(410))
}

/// Spawns the notification send off the routing hot path: looks up the
/// destination peer's subscriptions inside the task (no mutex held across
/// the network) and sends to each.
pub fn spawn_notify(
    store: Arc<PushStore>,
    sender: Arc<dyn PushSender>,
    dest_peer: String,
    payload: PushPayload,
) {
    tokio::spawn(async move {
        let subs = match store.list_for_peer(&dest_peer) {
            Ok(subs) => subs,
            Err(e) => {
                tracing::warn!(%dest_peer, "push: subscription lookup failed: {e}");
                return;
            }
        };
        if subs.is_empty() {
            // Silent drop used to leave no trace — log it so a "no push"
            // field report can be told apart from a send failure.
            tracing::info!("push: no subscriptions for peer {dest_peer}, frame dropped");
            return;
        }
        let json = payload.to_json();
        for sub in &subs {
            let sender = sender.clone();
            let sub = sub.clone();
            let json = json.clone();
            let store = store.clone();
            tokio::spawn(async move {
                if let Err(e) = sender.send(&sub, &json).await {
                    if is_dead_subscription(&e) {
                        // 404/410: the push service says this subscription is
                        // gone — drop the stored row so we stop trying (R4).
                        match store.remove_subscription(&sub.endpoint) {
                            Ok(true) => tracing::info!(
                                endpoint = %sub.endpoint,
                                "push: removed dead subscription ({e})"
                            ),
                            Ok(false) => {}
                            Err(re) => tracing::warn!(
                                endpoint = %sub.endpoint,
                                "push: failed to remove dead subscription: {re}"
                            ),
                        }
                    } else {
                        tracing::warn!(endpoint = %sub.endpoint, "push send failed: {e}");
                    }
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Base64-encode a frame JSON and run the pipeline; assert title/body/tag.
    fn notify(frame: serde_json::Value) -> PushPayload {
        let ct = B64.encode(serde_json::to_vec(&frame).unwrap());
        should_notify("p1", &ct).expect("known type must notify")
    }

    #[test]
    fn agent_done_notifies_turn_complete() {
        let p = notify(serde_json::json!({"type": "agent_done"}));
        assert_eq!(p.title, "Pi Tether");
        assert_eq!(p.body, "Turn complete");
        assert_eq!(p.tag, "peer:p1:agent_done");
    }

    #[test]
    fn tool_result_error_body_and_tag() {
        let p = notify(serde_json::json!({
            "type": "tool_result",
            "tool_call_id": "tc_9",
            "is_error": true,
            "name": "bash",
            "error": "exit 1: boom",
        }));
        assert!(p.body.contains("Tool bash failed"));
        assert!(p.body.contains("exit 1: boom"));
        assert_eq!(p.tag, "peer:p1:tc_9");
    }

    #[test]
    fn tool_result_error_detail_truncated_to_80() {
        let long = "x".repeat(200);
        let p = notify(serde_json::json!({
            "type": "tool_result",
            "toolCallId": "tc_1",
            "is_error": true,
            "message": long,
        }));
        assert!(p.body.contains("Tool tool failed"), "got {}", p.body);
        assert!(p.body.contains(&"x".repeat(80)));
        assert!(!p.body.contains(&"x".repeat(81)), "detail not truncated");
    }

    #[test]
    fn tool_result_ok_keeps_finished() {
        let p = notify(serde_json::json!({
            "type": "tool_result",
            "tool_call_id": "tc_2",
            "name": "read",
            "result": "file contents",
        }));
        assert_eq!(p.body, "Tool read finished");
        assert_eq!(p.tag, "peer:p1:tc_2");
    }

    #[test]
    fn tool_result_no_name_falls_back_to_tool() {
        let p = notify(serde_json::json!({"type": "tool_result", "is_error": true}));
        assert_eq!(p.body, "Tool tool failed");
        assert_eq!(p.tag, "peer:p1:tool_result");
    }

    #[test]
    fn select_confirm_use_title_then_question_fallback() {
        let titled = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "select",
            "title": "Pick a model",
            "questions": [{"question": "which?"}],
        }));
        assert_eq!(titled.body, "Pick a model");
        assert_eq!(titled.tag, "peer:p1:extension_ui_request");

        let fallback = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "confirm",
            "questions": [{"question": "Delete everything?"}],
        }));
        assert_eq!(fallback.body, "Delete everything?");

        let none = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "select",
        }));
        assert_eq!(none.body, "Pi is asking you something");
    }

    #[test]
    fn agent_message_text_and_tag_id() {
        let plain = notify(serde_json::json!({"type": "agent_message", "text": "hello"}));
        assert_eq!(plain.body, "hello");
        assert_eq!(plain.tag, "peer:p1:agent_message");

        let with_id = notify(serde_json::json!({
            "type": "agent_message",
            "id": "msg_7",
            "text": "hi",
        }));
        assert_eq!(with_id.tag, "peer:p1:msg_7");

        let empty = notify(serde_json::json!({"type": "agent_message", "text": ""}));
        assert_eq!(empty.body, DEFAULT_BODY);
    }

    #[test]
    fn silent_types_return_none() {
        for t in ["thinking_chunk", "agent_chunk", "tool_request"] {
            let ct = B64.encode(serde_json::to_vec(&serde_json::json!({"type": t})).unwrap());
            assert!(should_notify("p1", &ct).is_none(), "{t} must not notify");
        }
    }

    #[test]
    fn unknown_type_uses_default_body_and_ct_tag() {
        let p = notify(serde_json::json!({"type": "brand_new_thing"}));
        assert_eq!(p.body, DEFAULT_BODY);
        assert_eq!(p.tag, "peer:p1:brand_new_thing");
    }

    /// Zero-subscription path: `spawn_notify` must drop the frame without
    /// attempting any send (and without panicking).
    #[tokio::test]
    async fn spawn_notify_zero_subscriptions_drops_without_send() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingSender(AtomicUsize);
        impl PushSender for CountingSender {
            fn send<'a>(
                &'a self,
                _sub: &'a store::PushSubscription,
                _payload: &'a serde_json::Value,
            ) -> futures_util::future::BoxFuture<'a, Result<(), String>> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            }
        }

        let store = Arc::new(store::PushStore::open_in_memory().unwrap());
        let sender = Arc::new(CountingSender(AtomicUsize::new(0)));
        spawn_notify(
            store,
            sender.clone(),
            "peer-no-subs".to_string(),
            PushPayload { title: "t".into(), body: "b".into(), tag: "g".into() },
        );
        // Let the spawned task run to completion before asserting.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert_eq!(sender.0.load(Ordering::SeqCst), 0, "no send may be attempted");
    }

    /// 404/410 → delete the stored row; 403 (and everything else) keeps it.
    #[test]
    fn dead_subscription_maps_404_410_only() {
        assert!(is_dead_subscription(
            "push service returned 404 Not Found: gone"
        ));
        assert!(is_dead_subscription(
            "push service returned 410 Gone: expired"
        ));
        assert!(!is_dead_subscription(
            "push service returned 403 Forbidden: BadJwtToken"
        ));
        assert!(!is_dead_subscription(
            "push service returned 500 Internal Server Error: boom"
        ));
        assert!(!is_dead_subscription("web-push send: connection refused"));
        assert!(!is_dead_subscription(
            "invalid endpoint: relative URL without a base"
        ));
    }
}
