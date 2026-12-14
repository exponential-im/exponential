//! The run's transcript, as the runner builds it: what the session did, in
//! the app's event shape (`dev-docs/AGENT_RUNS.md`).
//!
//! Vendor-neutral: it reads `AgentEvent`s, never a CLI's own output. The
//! owner sees the result as the growing tool count on the run's pill and as
//! the transcript under it.

use serde_json::{json, Value};

use super::driver::AgentEvent;
use super::run_api::{clip, RunEvent, MAX_EVENTS_PER_BATCH};

/// How much of a text, a tool input or a tool output one event carries.
const MAX_TEXT_CHARS: usize = 2000;
const MAX_TOOL_CHARS: usize = 500;

/// The events the app does not have yet, numbered in the order they happened.
pub struct EventLog {
    next_seq: u64,
    pending: Vec<RunEvent>,
}

impl EventLog {
    /// `first_seq` is the first number the app left free for this runner.
    pub fn starting_at(first_seq: u64) -> Self {
        Self { next_seq: first_seq.max(1), pending: Vec::new() }
    }

    /// Note what the session just did. An event that is not part of the
    /// transcript (the end of the turn) adds nothing.
    pub fn record(&mut self, event: &AgentEvent) {
        let Some((kind, payload)) = translate(event) else { return };
        self.pending.push(RunEvent { seq: self.next_seq, kind, payload });
        self.next_seq += 1;
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    /// The oldest events not yet sent, at most one call's worth.
    pub fn next_batch(&self) -> &[RunEvent] {
        &self.pending[..self.pending.len().min(MAX_EVENTS_PER_BATCH)]
    }

    /// The app has the first `count` events; forget them.
    pub fn sent(&mut self, count: usize) {
        self.pending.drain(..count.min(self.pending.len()));
    }
}

fn translate(event: &AgentEvent) -> Option<(&'static str, Value)> {
    match event {
        AgentEvent::Text(text) => Some(("text", json!({ "text": clip(text, MAX_TEXT_CHARS) }))),
        AgentEvent::ToolCall { server, tool, input } => {
            let mut payload = json!({ "tool": tool, "input": clip(&input.to_string(), MAX_TOOL_CHARS) });
            if let Some(server) = server {
                payload["server"] = json!(server);
            }
            Some(("tool_call", payload))
        }
        AgentEvent::ToolResult { output, is_error: false } => {
            Some(("tool_result", json!({ "output": clip(output, MAX_TOOL_CHARS) })))
        }
        AgentEvent::ToolResult { output, is_error: true } => {
            Some(("error", json!({ "message": clip(output, MAX_TOOL_CHARS) })))
        }
        AgentEvent::Error(message) => Some(("error", json!({ "message": clip(message, MAX_TEXT_CHARS) }))),
        AgentEvent::Done { .. } => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_agent::claude::fixtures::{events_of, MCP_TOOL_CALL};
    use crate::local_agent::driver::Usage;

    fn log_of(events: &[AgentEvent], first_seq: u64) -> EventLog {
        let mut log = EventLog::starting_at(first_seq);
        events.iter().for_each(|event| log.record(event));
        log
    }

    #[test]
    fn a_recorded_session_becomes_a_numbered_transcript() {
        let log = log_of(&events_of(MCP_TOOL_CALL), 2);
        let batch = log.next_batch();

        let kinds: Vec<&str> = batch.iter().map(|event| event.kind).collect();
        assert_eq!(kinds, ["text", "tool_call", "tool_result", "text"]);
        // Numbered from the seq the app left free, with no gaps.
        let seqs: Vec<u64> = batch.iter().map(|event| event.seq).collect();
        assert_eq!(seqs, [2, 3, 4, 5]);
        // The tool is named without the CLI's own prefix; the server is beside it.
        assert_eq!(batch[1].payload["tool"], "comments");
        assert_eq!(batch[1].payload["server"], "exponential");
        assert!(batch[1].payload["input"].as_str().unwrap().contains("Hello from the local agent."));
        assert!(batch[2].payload["output"].as_str().unwrap().contains("Hello from the local agent."));
    }

    #[test]
    fn each_kind_of_event_has_the_payload_the_transcript_reads() {
        let log = log_of(
            &[
                AgentEvent::Text("Looking.".to_owned()),
                AgentEvent::ToolCall { server: None, tool: "WebSearch".to_owned(), input: json!({ "query": "x" }) },
                AgentEvent::ToolResult { output: "no such page".to_owned(), is_error: true },
                AgentEvent::Error("Not signed in".to_owned()),
                AgentEvent::Done { session_id: None, model: None, result: None, usage: Usage::default() },
            ],
            1,
        );
        let batch = log.next_batch();

        assert_eq!(batch.len(), 4, "the end of the turn is not a transcript entry");
        assert_eq!((batch[0].kind, &batch[0].payload), ("text", &json!({ "text": "Looking." })));
        assert_eq!(batch[1].kind, "tool_call");
        assert_eq!(batch[1].payload, json!({ "tool": "WebSearch", "input": r#"{"query":"x"}"# }));
        assert_eq!((batch[2].kind, &batch[2].payload), ("error", &json!({ "message": "no such page" })));
        assert_eq!((batch[3].kind, &batch[3].payload), ("error", &json!({ "message": "Not signed in" })));
    }

    #[test]
    fn long_text_is_cut_so_the_app_does_not_refuse_the_batch() {
        let log = log_of(
            &[
                AgentEvent::Text("a".repeat(5000)),
                AgentEvent::ToolResult { output: "b".repeat(5000), is_error: false },
            ],
            1,
        );
        let batch = log.next_batch();
        assert_eq!(batch[0].payload["text"].as_str().unwrap().chars().count(), MAX_TEXT_CHARS);
        assert_eq!(batch[1].payload["output"].as_str().unwrap().chars().count(), MAX_TOOL_CHARS);
    }

    #[test]
    fn a_batch_is_at_most_what_one_call_takes_and_stays_until_it_is_sent() {
        let events: Vec<AgentEvent> = (0..450).map(|n| AgentEvent::Text(format!("line {n}"))).collect();
        let mut log = log_of(&events, 1);

        assert_eq!(log.next_batch().len(), 200);
        // Not sent yet: the same batch comes back, so a failed call is repeated.
        assert_eq!(log.next_batch()[0].seq, 1);
        log.sent(200);
        assert_eq!(log.next_batch()[0].seq, 201);
        log.sent(200);
        assert_eq!(log.next_batch().len(), 50);
        log.sent(50);
        assert!(log.is_empty());
    }

    #[test]
    fn numbering_never_starts_below_one() {
        let log = log_of(&[AgentEvent::Text("x".to_owned())], 0);
        assert_eq!(log.next_batch()[0].seq, 1);
    }
}
