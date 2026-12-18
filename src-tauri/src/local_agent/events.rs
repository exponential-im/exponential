//! The run's transcript, as the runner builds it: what the session did, in
//! the app's event shape (`dev-docs/AGENT_RUNS.md`).
//!
//! Vendor-neutral: it reads `AgentEvent`s, never a CLI's own output. The
//! owner sees the result as the growing tool count on the run's pill and as
//! the transcript under it.

use serde_json::{json, Value};

use super::driver::AgentEvent;
use super::run_api::{clip, RunEvent, MAX_EVENTS_PER_BATCH};
use crate::wiki_mcp;

/// How much of a text, a tool input or a tool output one event carries.
const MAX_TEXT_CHARS: usize = 2000;
const MAX_TOOL_CHARS: usize = 500;

/// Stands in the transcript for what a wiki tool answered. The transcript goes
/// to the app, and the wiki is a folder on this device that nobody chose to
/// upload. Which page was read is in the call.
const WIKI_TEXT_WITHHELD: &str = "(wiki text stays on this device)";

/// The app's own tools for a session that works an Agent run. The app offers
/// them on its MCP endpoint for that run only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunTool {
    /// A one-line note for the transcript. The app writes nothing for it: the
    /// runner records the line.
    ReportProgress,
    /// The session asks its owner a question. The app parks the run.
    AskOwner,
    /// The session finishes the run itself.
    FinishRun,
}

impl RunTool {
    /// The run tool this event calls, if it calls one.
    pub fn called_by(event: &AgentEvent) -> Option<Self> {
        let AgentEvent::ToolCall { server: Some(_), tool, .. } = event else { return None };
        match tool.as_str() {
            "report_progress" => Some(Self::ReportProgress),
            "ask_owner" => Some(Self::AskOwner),
            "finish_run" => Some(Self::FinishRun),
            _ => None,
        }
    }
}

/// What becomes of the result of a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResultIs {
    /// An entry with its text.
    Shown,
    /// A run tool's: not an entry.
    Skipped,
    /// A wiki tool's: an entry without its text.
    Withheld,
}

/// The events the app does not have yet, numbered in the order they happened.
pub struct EventLog {
    next_seq: u64,
    pending: Vec<RunEvent>,
    /// The calls that have not answered. A message can hold more than one call,
    /// so a result is matched to its call by the CLI's id.
    unanswered: Vec<(String, ResultIs)>,
    /// A run tool was called without an id: the next result that matches no
    /// call is taken as its answer.
    skip_next: bool,
    /// The session called a wiki tool. From then on a result that matches no
    /// call can hold wiki text, so its text is withheld.
    wiki_was_called: bool,
}

impl EventLog {
    /// `first_seq` is the first number the app left free for this runner.
    pub fn starting_at(first_seq: u64) -> Self {
        Self {
            next_seq: first_seq.max(1),
            pending: Vec::new(),
            unanswered: Vec::new(),
            skip_next: false,
            wiki_was_called: false,
        }
    }

    /// Note what the session just did. An event that is not part of the
    /// transcript (the end of the turn) adds nothing.
    pub fn record(&mut self, event: &AgentEvent) {
        let entry = match (RunTool::called_by(event), event) {
            (Some(tool), AgentEvent::ToolCall { id, input, .. }) => {
                self.expect(id.as_deref(), ResultIs::Skipped);
                match tool {
                    // The session's own progress line: a note, not a tool row.
                    RunTool::ReportProgress => input
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|text| !text.trim().is_empty())
                        .map(|text| ("text", json!({ "text": clip(text, MAX_TOOL_CHARS) }))),
                    // The app writes these two into the transcript itself,
                    // as it ends the run.
                    RunTool::AskOwner | RunTool::FinishRun => None,
                }
            }
            (None, AgentEvent::ToolCall { id, server, .. }) => {
                let is_wiki = server.as_deref() == Some(wiki_mcp::SERVER_NAME);
                self.wiki_was_called |= is_wiki;
                self.expect(id.as_deref(), if is_wiki { ResultIs::Withheld } else { ResultIs::Shown });
                translate(event)
            }
            (_, AgentEvent::ToolResult { call_id, is_error, .. }) => match self.result_of(call_id.as_deref()) {
                ResultIs::Skipped => None,
                // Why a wiki tool refused is not wiki text.
                ResultIs::Withheld if !is_error => Some(("tool_result", json!({ "output": WIKI_TEXT_WITHHELD }))),
                _ => translate(event),
            },
            _ => translate(event),
        };
        let Some((kind, payload)) = entry else { return };
        self.pending.push(RunEvent { seq: self.next_seq, kind, payload });
        self.next_seq += 1;
    }

    /// Remember what to do with the result of the call `id`.
    fn expect(&mut self, id: Option<&str>, result: ResultIs) {
        match id {
            Some(id) => self.unanswered.push((id.to_owned(), result)),
            None => self.skip_next |= result == ResultIs::Skipped,
        }
    }

    /// What to do with this result. Each call is answered once.
    fn result_of(&mut self, call_id: Option<&str>) -> ResultIs {
        let known = call_id.and_then(|call_id| self.unanswered.iter().position(|(id, _)| id == call_id));
        match known {
            Some(at) => self.unanswered.swap_remove(at).1,
            None if std::mem::take(&mut self.skip_next) => ResultIs::Skipped,
            None if self.wiki_was_called => ResultIs::Withheld,
            None => ResultIs::Shown,
        }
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
        AgentEvent::ToolCall { server, tool, input, .. } => {
            let mut payload = json!({ "tool": tool, "input": clip(&input.to_string(), MAX_TOOL_CHARS) });
            if let Some(server) = server {
                payload["server"] = json!(server);
            }
            Some(("tool_call", payload))
        }
        AgentEvent::ToolResult { output, is_error: false, .. } => {
            Some(("tool_result", json!({ "output": clip(output, MAX_TOOL_CHARS) })))
        }
        AgentEvent::ToolResult { output, is_error: true, .. } => {
            Some(("error", json!({ "message": clip(output, MAX_TOOL_CHARS) })))
        }
        AgentEvent::Error(message) => Some(("error", json!({ "message": clip(message, MAX_TEXT_CHARS) }))),
        // The transcript shows a `log` event's text as it is.
        AgentEvent::Notice(notice) => Some(("log", json!({ "text": clip(notice, MAX_TEXT_CHARS) }))),
        AgentEvent::Done { .. } | AgentEvent::SessionGone => None,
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
                AgentEvent::ToolCall { id: None, server: None, tool: "WebSearch".to_owned(), input: json!({ "query": "x" }) },
                AgentEvent::ToolResult { call_id: None, output: "no such page".to_owned(), is_error: true },
                AgentEvent::Error("Not signed in".to_owned()),
                AgentEvent::Notice("The wiki tools are not available.".to_owned()),
                AgentEvent::Done { session_id: None, model: None, result: None, usage: Usage::default() },
            ],
            1,
        );
        let batch = log.next_batch();

        assert_eq!(batch.len(), 5, "the end of the turn is not a transcript entry");
        assert_eq!((batch[0].kind, &batch[0].payload), ("text", &json!({ "text": "Looking." })));
        assert_eq!(batch[1].kind, "tool_call");
        assert_eq!(batch[1].payload, json!({ "tool": "WebSearch", "input": r#"{"query":"x"}"# }));
        assert_eq!((batch[2].kind, &batch[2].payload), ("error", &json!({ "message": "no such page" })));
        assert_eq!((batch[3].kind, &batch[3].payload), ("error", &json!({ "message": "Not signed in" })));
        // A notice is the shell's own line: not the session's words, not a failure.
        assert_eq!((batch[4].kind, &batch[4].payload), ("log", &json!({ "text": "The wiki tools are not available." })));
    }

    #[test]
    fn long_text_is_cut_so_the_app_does_not_refuse_the_batch() {
        let log = log_of(
            &[
                AgentEvent::Text("a".repeat(5000)),
                AgentEvent::ToolResult { call_id: None, output: "b".repeat(5000), is_error: false },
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

    fn run_tool(tool: &str, input: Value) -> AgentEvent {
        AgentEvent::ToolCall { id: None, server: Some("exponential".to_owned()), tool: tool.to_owned(), input }
    }

    fn result(output: &str) -> AgentEvent {
        AgentEvent::ToolResult { call_id: None, output: output.to_owned(), is_error: false }
    }

    #[test]
    fn a_progress_note_is_a_line_of_text_not_a_tool_row() {
        let log = log_of(
            &[
                run_tool("report_progress", json!({ "text": "Searching the CRM" })),
                result(r#"{"ok":true,"text":"Searching the CRM"}"#),
                run_tool("search", json!({ "query": "venues" })),
                result("3 results"),
            ],
            2,
        );
        let batch = log.next_batch();

        let kinds: Vec<&str> = batch.iter().map(|event| event.kind).collect();
        // The note, then the real tool and its result. The note's own result is not an entry.
        assert_eq!(kinds, ["text", "tool_call", "tool_result"]);
        assert_eq!(batch[0].payload, json!({ "text": "Searching the CRM" }));
        assert_eq!(batch[1].payload["tool"], "search");
        assert_eq!(batch[2].payload["output"], "3 results");
        assert_eq!(batch.iter().map(|event| event.seq).collect::<Vec<_>>(), [2, 3, 4]);
    }

    #[test]
    fn the_transcript_names_the_wiki_page_and_never_carries_its_text() {
        let call = |id: Option<&str>, server: &str, tool: &str, input: Value| AgentEvent::ToolCall {
            id: id.map(str::to_owned),
            server: Some(server.to_owned()),
            tool: tool.to_owned(),
            input,
        };
        let answer = |id: Option<&str>, output: &str, is_error: bool| AgentEvent::ToolResult {
            call_id: id.map(str::to_owned),
            output: output.to_owned(),
            is_error,
        };
        let log = log_of(
            &[
                // Two calls in one message, answered in the other order.
                call(Some("a"), "wiki", "wiki_read_page", json!({ "path": "people/ada.md" })),
                call(Some("b"), "exponential", "search", json!({ "query": "venues" })),
                answer(Some("b"), "3 results", false),
                answer(Some("a"), "Ada prefers trains.", false),
                // A CLI that gives no ids.
                call(None, "wiki", "wiki_search", json!({ "query": "trains" })),
                answer(None, "Ada prefers trains.", false),
                call(Some("c"), "wiki", "wiki_read_page", json!({ "path": "gone.md" })),
                answer(Some("c"), "no such page", true),
            ],
            2,
        );
        let batch = log.next_batch();

        assert!(batch[0].payload["input"].as_str().unwrap().contains("people/ada.md"));
        assert_eq!(batch[2].payload["output"], "3 results");
        assert_eq!(batch[3].payload["output"], WIKI_TEXT_WITHHELD);
        assert_eq!(batch[5].payload["output"], WIKI_TEXT_WITHHELD);
        assert_eq!((batch[7].kind, &batch[7].payload), ("error", &json!({ "message": "no such page" })));
        assert!(!batch.iter().any(|event| event.payload.to_string().contains("Ada prefers")));
    }

    #[test]
    fn a_result_that_matches_no_call_is_withheld_once_the_wiki_was_read() {
        let call = |id: Option<&str>, server: Option<&str>, tool: &str| AgentEvent::ToolCall {
            id: id.map(str::to_owned),
            server: server.map(str::to_owned),
            tool: tool.to_owned(),
            input: json!({}),
        };
        let answer = |id: Option<&str>, output: &str| AgentEvent::ToolResult {
            call_id: id.map(str::to_owned),
            output: output.to_owned(),
            is_error: false,
        };
        let outputs = |events: &[AgentEvent]| -> Vec<String> {
            let log = log_of(events, 1);
            let results = log.next_batch().iter().filter(|event| event.kind == "tool_result");
            results.map(|event| event.payload["output"].as_str().unwrap().to_owned()).collect()
        };

        // Without ids, nobody can say which of the two results is the wiki's.
        let wiki = call(None, Some("wiki"), "wiki_read_page");
        let web = call(None, None, "WebSearch");
        for results in [["3 links", "Ada prefers trains."], ["Ada prefers trains.", "3 links"]] {
            let shown = outputs(&[wiki.clone(), web.clone(), answer(None, results[0]), answer(None, results[1])]);
            assert_eq!(shown, [WIKI_TEXT_WITHHELD; 2]);
        }
        // An id on only one side of the wiki call does not help either.
        assert_eq!(outputs(&[wiki.clone(), answer(Some("a"), "Ada prefers trains.")]), [WIKI_TEXT_WITHHELD]);
        let wiki_with_id = call(Some("a"), Some("wiki"), "wiki_read_page");
        assert_eq!(outputs(&[wiki_with_id, answer(None, "Ada prefers trains.")]), [WIKI_TEXT_WITHHELD]);
        // A result that names an ordinary call is that call's.
        let web_with_id = call(Some("b"), None, "WebSearch");
        assert_eq!(outputs(&[wiki, web_with_id, answer(Some("b"), "3 links")]), ["3 links"]);
        // With no wiki read, there is nothing to withhold.
        assert_eq!(outputs(&[web, answer(None, "3 links")]), ["3 links"]);
    }

    #[test]
    fn the_app_writes_the_question_and_the_finish_itself() {
        for tool in ["ask_owner", "finish_run"] {
            let log = log_of(
                &[
                    AgentEvent::Text("One more thing.".to_owned()),
                    run_tool(tool, json!({ "question": "Which city?", "summary": "Done." })),
                    result(r#"{"finished":true}"#),
                ],
                2,
            );
            let kinds: Vec<&str> = log.next_batch().iter().map(|event| event.kind).collect();
            assert_eq!(kinds, ["text"], "{tool}");
        }
    }

    #[test]
    fn only_the_apps_own_tools_are_run_tools() {
        // A built-in tool of the CLI that happens to share a name is an ordinary tool.
        let built_in =
            AgentEvent::ToolCall { id: None, server: None, tool: "ask_owner".to_owned(), input: json!({}) };
        assert_eq!(RunTool::called_by(&built_in), None);
        assert_eq!(RunTool::called_by(&run_tool("comments", json!({}))), None);
        assert_eq!(RunTool::called_by(&run_tool("ask_owner", json!({}))), Some(RunTool::AskOwner));
        assert_eq!(RunTool::called_by(&run_tool("finish_run", json!({}))), Some(RunTool::FinishRun));
        assert_eq!(RunTool::called_by(&run_tool("report_progress", json!({}))), Some(RunTool::ReportProgress));
        assert_eq!(RunTool::called_by(&AgentEvent::Text("ask_owner".to_owned())), None);
    }

    #[test]
    fn numbering_never_starts_below_one() {
        let log = log_of(&[AgentEvent::Text("x".to_owned())], 0);
        assert_eq!(log.next_batch()[0].seq, 1);
    }
}
