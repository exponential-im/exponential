//! The app's run-claim API, as the runner sees it (`dev-docs/AGENT_RUNS.md`,
//! "Local runner procedures").
//!
//! The app owns run state; the runner only reports. Each call is a tRPC
//! mutation over HTTP with the runner key as the Bearer token, and each is
//! safe to send again.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// One message of the brief, as the hosted Assistant would receive it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Message {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ClaimedAction {
    pub name: String,
    /// Where the Action came from. `"matrix"` is a Room run (ADR-0094): its
    /// answer goes to a whole Matrix room. An app from before the field sends
    /// nothing: `None`.
    #[serde(default)]
    pub source: Option<String>,
}

impl ClaimedAction {
    /// A Room run's answer is read by everyone in the room, so it never gets
    /// the owner's local wiki.
    pub fn is_room_run(&self) -> bool {
        self.source.as_deref() == Some("matrix")
    }
}

/// A run this runner now holds.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedRun {
    pub id: String,
    pub action: ClaimedAction,
    /// The persona and AI instructions (`system`), then the brief (`user`).
    pub messages: Vec<Message>,
    /// The first `seq` this runner may use. The app numbers its own events in
    /// the same sequence, and drops a `seq` it already has. An app that does
    /// not say gets 1.
    #[serde(default)]
    pub next_seq: Option<u64>,
    /// The model the owner chose in Settings, or `None` for the CLI's own
    /// default. An app from before the field sends nothing: `None`.
    #[serde(default)]
    pub model: Option<String>,
}

/// One entry of the run's transcript, numbered by the runner.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RunEvent {
    pub seq: u64,
    /// `text`, `tool_call`, `tool_result` or `error`.
    pub kind: &'static str,
    pub payload: Value,
}

/// The most events one `appendEvents` call takes.
pub const MAX_EVENTS_PER_BATCH: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FinishStatus {
    Succeeded,
    Failed,
}

/// What the runner tells the app when a run ends.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishInput {
    pub status: FinishStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// The app answered and refused. Sending the same call again will not help.
    Refused { code: String, message: String },
    /// The app did not answer, or answered with something that is not tRPC.
    Unreachable(String),
    /// The app answered with a redirect. It is never followed blindly: the
    /// caller decides whether `location` is still the same site.
    Moved { location: String },
}

impl ApiError {
    /// The app says this run is no longer this runner's to work: the owner
    /// cancelled it, the sweep ended it, another runner holds it, or the key
    /// was revoked. The runner stops the CLI and reports nothing more.
    pub fn means_the_run_is_lost(&self) -> bool {
        matches!(
            self,
            ApiError::Refused { code, .. }
                if matches!(code.as_str(), "PRECONDITION_FAILED" | "NOT_FOUND" | "FORBIDDEN" | "UNAUTHORIZED")
        )
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Refused { code, message } => write!(f, "{code}: {message}"),
            ApiError::Unreachable(detail) => write!(f, "could not reach the app: {detail}"),
            ApiError::Moved { location } => write!(f, "the app redirected to {location}"),
        }
    }
}

pub trait RunApi {
    /// Claim the oldest queued run, or `None` when nothing waits.
    fn claim(&self, runner_id: &str) -> Result<Option<ClaimedRun>, ApiError>;
    /// Keep a claimed run alive. `Ok(false)` means the run left RUNNING while
    /// the call was under way: the owner cancelled it.
    fn heartbeat(&self, run_id: &str, runner_id: &str) -> Result<bool, ApiError>;
    /// Add events to the run's transcript. The app ignores a `seq` it already
    /// has, so a batch that failed is simply sent again.
    fn append_events(&self, run_id: &str, runner_id: &str, events: &[RunEvent]) -> Result<(), ApiError>;
    fn finish(&self, run_id: &str, runner_id: &str, outcome: &FinishInput) -> Result<(), ApiError>;
}

/// The longest a field the app caps may be, so a long answer is cut, not refused.
pub const MAX_SUMMARY_CHARS: usize = 10_000;
pub const MAX_ERROR_CHARS: usize = 2_000;

/// Cut to at most `max` characters; a cut text ends in `…`.
pub fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut cut: String = text.chars().take(max.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

/// tRPC codes that mean "the app said no". Anything else is worth another try.
const REFUSAL_CODES: &[&str] = &[
    "BAD_REQUEST",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "NOT_FOUND",
    "PRECONDITION_FAILED",
];

pub struct HttpRunApi {
    base_url: String,
    runner_key: String,
    client: reqwest::blocking::Client,
}

impl HttpRunApi {
    /// `base_url` is the instance this shell is pinned to; `runner_key` is the
    /// secret from the keychain.
    pub fn new(base_url: &str, runner_key: &str) -> Result<Self, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30))
            // Never follow a redirect: it could carry the runner key to
            // another host, and it turns a POST into a GET.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            base_url: base_url.trim_end_matches('/').to_owned(),
            runner_key: runner_key.to_owned(),
            client,
        })
    }

    fn mutate(&self, procedure: &str, input: &Value) -> Result<Value, ApiError> {
        let body = serde_json::to_vec(&json!({ "json": input }))
            .map_err(|e| ApiError::Unreachable(e.to_string()))?;
        let response = self
            .client
            .post(format!("{}/api/trpc/{procedure}", self.base_url))
            .bearer_auth(&self.runner_key)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .map_err(|e| ApiError::Unreachable(e.without_url().to_string()))?;
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            return Err(ApiError::Moved { location });
        }
        let text = response
            .text()
            .map_err(|e| ApiError::Unreachable(e.without_url().to_string()))?;
        parse_trpc_response(status.as_u16(), &text)
    }
}

/// Read a tRPC answer: `{"result":{"data":{"json":…}}}` or
/// `{"error":{"json":{"message":…,"data":{"code":…}}}}`.
fn parse_trpc_response(status: u16, text: &str) -> Result<Value, ApiError> {
    let parsed: Value = serde_json::from_str(text)
        .map_err(|_| ApiError::Unreachable(format!("HTTP {status} with a body that is not JSON")))?;
    if let Some(error) = parsed.pointer("/error/json") {
        let code = error
            .pointer("/data/code")
            .and_then(Value::as_str)
            .unwrap_or("UNKNOWN")
            .to_owned();
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        return Err(if REFUSAL_CODES.contains(&code.as_str()) {
            ApiError::Refused { code, message }
        } else {
            ApiError::Unreachable(format!("{code}: {message}"))
        });
    }
    match parsed.pointer("/result/data") {
        // A procedure that returns `null` or nothing has no `json` member.
        Some(data) => Ok(data.get("json").cloned().unwrap_or(Value::Null)),
        None => Err(ApiError::Unreachable(format!("HTTP {status} without a tRPC result"))),
    }
}

impl RunApi for HttpRunApi {
    fn claim(&self, runner_id: &str) -> Result<Option<ClaimedRun>, ApiError> {
        let data = self.mutate("agentRun.claim", &json!({ "runnerId": runner_id }))?;
        if data.is_null() {
            return Ok(None);
        }
        serde_json::from_value(data)
            .map(Some)
            .map_err(|e| ApiError::Unreachable(format!("the claimed run has an unexpected shape: {e}")))
    }

    fn heartbeat(&self, run_id: &str, runner_id: &str) -> Result<bool, ApiError> {
        let data = self.mutate("agentRun.heartbeat", &json!({ "runId": run_id, "runnerId": runner_id }))?;
        // An answer without `ok` is an app this runner does not know: carry on.
        Ok(data.get("ok").and_then(Value::as_bool).unwrap_or(true))
    }

    fn append_events(&self, run_id: &str, runner_id: &str, events: &[RunEvent]) -> Result<(), ApiError> {
        let input = json!({ "runId": run_id, "runnerId": runner_id, "events": events });
        self.mutate("agentRun.appendEvents", &input).map(|_| ())
    }

    fn finish(&self, run_id: &str, runner_id: &str, outcome: &FinishInput) -> Result<(), ApiError> {
        let mut input = serde_json::to_value(outcome).map_err(|e| ApiError::Unreachable(e.to_string()))?;
        input["runId"] = json!(run_id);
        input["runnerId"] = json!(runner_id);
        self.mutate("agentRun.finish", &input).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claimed_run_parses_from_the_apps_answer() {
        let body = r#"{"result":{"data":{"json":{"id":"run_1","actionId":"act_1","predecessorId":null,
            "claimedBy":"my-mac","startedAt":"2026-12-14T20:03:00.490Z",
            "action":{"id":"act_1","name":"Say hello","description":null},
            "owner":{"id":"u1","name":"Dev Fixture"},
            "messages":[{"role":"system","content":"You are Aria."},{"role":"user","content":"Do it."}]},
            "meta":{"values":{"startedAt":["Date"]}}}}}"#;
        let data = parse_trpc_response(200, body).unwrap();
        let run: ClaimedRun = serde_json::from_value(data).unwrap();
        assert_eq!(run.id, "run_1");
        assert_eq!(run.action.name, "Say hello");
        assert_eq!(run.messages.len(), 2);
        assert_eq!(run.messages[1].role, "user");
        // An app from before `nextSeq` and `model`.
        assert_eq!(run.next_seq, None);
        assert_eq!(run.model, None);
    }

    #[test]
    fn a_claimed_run_carries_the_owners_model_or_none() {
        let run: ClaimedRun = serde_json::from_value(json!({
            "id": "run_1", "model": "sonnet", "action": { "name": "Say hello" }, "messages": [],
        }))
        .unwrap();
        assert_eq!(run.model.as_deref(), Some("sonnet"));

        let run: ClaimedRun = serde_json::from_value(json!({
            "id": "run_1", "model": null, "action": { "name": "Say hello" }, "messages": [],
        }))
        .unwrap();
        assert_eq!(run.model, None);
    }

    #[test]
    fn a_claimed_run_carries_the_first_seq_the_runner_may_use() {
        let run: ClaimedRun = serde_json::from_value(json!({
            "id": "run_1", "nextSeq": 2, "action": { "name": "Say hello" }, "messages": [],
        }))
        .unwrap();
        assert_eq!(run.next_seq, Some(2));
    }

    #[test]
    fn an_event_goes_out_as_seq_kind_and_payload() {
        let event = RunEvent { seq: 2, kind: "tool_call", payload: json!({ "tool": "comments" }) };
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            json!({ "seq": 2, "kind": "tool_call", "payload": { "tool": "comments" } })
        );
    }

    #[test]
    fn a_refusal_that_names_the_run_as_gone_means_stop() {
        let refused = |code: &str| ApiError::Refused { code: code.to_owned(), message: String::new() };
        // Cancelled or timed out, deleted, held by another runner, key revoked.
        assert!(refused("PRECONDITION_FAILED").means_the_run_is_lost());
        assert!(refused("NOT_FOUND").means_the_run_is_lost());
        assert!(refused("FORBIDDEN").means_the_run_is_lost());
        assert!(refused("UNAUTHORIZED").means_the_run_is_lost());
        // A bad payload or a network fault says nothing about the run.
        assert!(!refused("BAD_REQUEST").means_the_run_is_lost());
        assert!(!ApiError::Unreachable("offline".to_owned()).means_the_run_is_lost());
    }

    #[test]
    fn an_empty_queue_is_null() {
        assert_eq!(parse_trpc_response(200, r#"{"result":{"data":{"json":null}}}"#), Ok(Value::Null));
        assert_eq!(parse_trpc_response(200, r#"{"result":{"data":{}}}"#), Ok(Value::Null));
    }

    #[test]
    fn a_revoked_key_is_a_refusal() {
        let body = r#"{"error":{"json":{"message":"UNAUTHORIZED","code":-32001,"data":{"code":"UNAUTHORIZED","httpStatus":401}}}}"#;
        assert_eq!(
            parse_trpc_response(401, body),
            Err(ApiError::Refused { code: "UNAUTHORIZED".to_owned(), message: "UNAUTHORIZED".to_owned() })
        );
    }

    #[test]
    fn a_server_fault_or_a_non_trpc_body_is_worth_another_try() {
        let fault = r#"{"error":{"json":{"message":"boom","data":{"code":"INTERNAL_SERVER_ERROR"}}}}"#;
        assert!(matches!(parse_trpc_response(500, fault), Err(ApiError::Unreachable(_))));
        assert!(matches!(parse_trpc_response(502, "<html>Bad gateway</html>"), Err(ApiError::Unreachable(_))));
        assert!(matches!(parse_trpc_response(200, "{}"), Err(ApiError::Unreachable(_))));
    }

    #[test]
    fn finish_sends_only_the_fields_it_has() {
        let outcome = FinishInput {
            status: FinishStatus::Succeeded,
            summary: Some("Done.".to_owned()),
            error: None,
            usage: None,
        };
        assert_eq!(
            serde_json::to_value(&outcome).unwrap(),
            json!({ "status": "SUCCEEDED", "summary": "Done." })
        );
    }

    #[test]
    fn clip_cuts_long_text_on_a_character_boundary() {
        assert_eq!(clip("short", 10), "short");
        assert_eq!(clip("héllo wörld", 6), "héllo…");
        assert_eq!(clip("héllo wörld", 6).chars().count(), 6);
    }
}
