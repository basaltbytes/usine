//! Scenes of the box that messages the agent of a run, in each state of its session.

use rune::TextEdit;
use serde_json::{Value, json};
use usine_rune_core::api::types::{AttemptOutcomeView, Can, TranscriptEventView};

use super::factory::{Moment, drawer as into_drawer, page};
use crate::state::{AppState, OutlineSelection, RunDrawerTab};

pub(crate) const ATTEMPT: &str = "att-2041-1";
const COMMAND: &str = "cargo nextest run -p usine-rune run_again";

/// What the session did last.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Session {
    Working,
    /// The operator paused it while its command still runs.
    Pausing,
    Paused,
    /// It answered an operator message that placed a Hold, and waits.
    Answered,
    Finished,
}

fn event(sequence: u64, at: &str, payload: Value) -> TranscriptEventView {
    TranscriptEventView {
        sequence,
        attempt_id: ATTEMPT.to_owned(),
        received_at: format!("2026-12-27T15:{at}Z"),
        direction: "outbound".to_owned(),
        target: None,
        operator: None,
        payload,
    }
}

pub(crate) fn session_event(
    sequence: u64,
    at: &str,
    tag: &str,
    fields: Value,
) -> TranscriptEventView {
    let mut body = json!({
        "_tag": tag,
        "session": {
            "_tag": "ChildSession", "id": "child-1", "parentId": "parent-1", "agent": "reviewer",
            "brain": {
                "harness": "codex", "model": "gpt-5.6-sol",
                "options": [{ "id": "effort", "label": "Effort", "value": "high", "valueLabel": "High" }]
            },
            "pool": "default"
        }
    });
    if let (Value::Object(body), Value::Object(fields)) = (&mut body, fields) {
        body.extend(fields);
    }
    event(
        sequence,
        at,
        json!({ "_tag": "SessionEvent", "event": body }),
    )
}

pub(crate) fn applied(sequence: u64, at: &str, action: Value, state: Value) -> TranscriptEventView {
    event(
        sequence,
        at,
        json!({
            "_tag": "InterventionApplied",
            "inputSequence": sequence,
            "intervention": {
                "operator": "operator",
                "target": { "_tag": "Child", "sessionId": "child-1" },
                "action": action
            },
            "state": state
        }),
    )
}

fn transcript(session: Session) -> Vec<TranscriptEventView> {
    let tests = json!({ "callId": "tests", "tool": "bash", "input": { "command": COMMAND } });
    let mut events = vec![
        session_event(1, "53:10", "SessionStarted", json!({})),
        session_event(
            2,
            "53:40",
            "TextOutput",
            json!({ "text": "I read the diff of #2035. `run_again` now asks the server for a new run, so the run in progress keeps its card." }),
        ),
        session_event(
            3,
            "54:05",
            "ToolStarted",
            json!({ "callId": "diff", "tool": "bash", "input": { "command": "gh pr diff 2035" } }),
        ),
        session_event(
            4,
            "54:07",
            "ToolFinished",
            json!({ "callId": "diff", "tool": "bash", "isError": false, "output": "4 files changed" }),
        ),
        session_event(
            5,
            "55:20",
            "TextOutput",
            json!({ "text": "The state change is right. I run the tests of the run page next." }),
        ),
        session_event(6, "55:32", "ToolStarted", tests),
    ];
    let paused = || {
        let state = json!({ "held": false, "paused": true });
        applied(7, "56:30", json!({ "_tag": "Interrupt" }), state)
    };
    let finished = |sequence, at| {
        session_event(
            sequence,
            at,
            "ToolFinished",
            json!({ "callId": "tests", "tool": "bash", "isError": false, "output": "24 tests run: 24 passed" }),
        )
    };
    match session {
        Session::Working => {}
        Session::Pausing => events.push(paused()),
        Session::Paused => {
            events.push(paused());
            events.push(finished(8, "56:41"));
        }
        Session::Finished => {
            events.push(finished(7, "56:41"));
            events.push(session_event(
                8,
                "56:50",
                "TextOutput",
                json!({ "text": "Approved. The tests of the run page pass." }),
            ));
            events.push(session_event(9, "56:51", "SessionFinished", json!({})));
        }
        Session::Answered => {
            events.push(finished(7, "56:02"));
            events.push(applied(
                8,
                "56:10",
                json!({ "_tag": "OperatorMessage", "id": "m-1", "message": "Does it also cover a run that waits for CI?" }),
                json!({ "held": true, "paused": false }),
            ));
            events.push(session_event(
                9,
                "56:30",
                "TextOutput",
                json!({ "text": "Yes. A run that waits for CI keeps its card too." }),
            ));
            events.push(session_event(
                10,
                "56:31",
                "SessionIdle",
                json!({ "message": "Yes.", "answeredOperator": true }),
            ));
        }
    }
    events
}

/// The run page of a review whose session is in `session`, with `draft` in the box.
pub(super) fn show(state: &mut AppState, session: Session, draft: &str) {
    page(state, Moment::Review);
    let Some(run) = &mut state.active_run else {
        return;
    };
    if let Some(detail) = &mut run.detail {
        detail.run.can.intervene = Can::allowed();
        for attempt in &mut detail.run.attempts {
            "reviewer".clone_into(&mut attempt.agent);
        }
        detail.transcript = transcript(session);
    }
    run.selected_attempt = Some(ATTEMPT.to_owned());
    run.selection = Some(OutlineSelection::Attempt {
        attempt_id: ATTEMPT.to_owned(),
        anchor: None,
    });
    run.composer_input = TextEdit::new(draft);
}

/// A message that the agent reads after its command.
pub(super) fn sent(state: &mut AppState) {
    show(state, Session::Working, "");
    let message = json!({
        "_tag": "OperatorMessage", "id": "m-1", "message": "Also check a run that waits for CI."
    });
    let held = json!({ "held": true, "paused": false, "queued": true });
    if let Some(detail) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
    {
        detail.transcript.push(applied(7, "56:30", message, held));
    }
}

/// A run that ended has no session to message, so the page has no box.
pub(super) fn finished(state: &mut AppState) {
    show(state, Session::Finished, "");
    let id = state.active_run.as_ref().map(|run| run.id.clone());
    let running = &mut state.desk.running;
    running.retain(|entry| Some(&entry.run.id) != id.as_ref());
    if let Some(detail) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
    {
        detail.run.state = "Succeeded".into();
        detail.run.can = Default::default();
        detail.run.can.run_again = Can::allowed();
        detail.duration.running_since = None;
        detail.duration.ended_millis = 231_000;
        if let Some(attempt) = detail.run.attempts.last_mut() {
            attempt.ended_at = Some("2026-12-27T15:56:51Z".to_owned());
            attempt.outcome = Some(AttemptOutcomeView::Succeeded { outcome: None });
        }
    }
}

/// The same box in the drawer.
pub(super) fn in_drawer(state: &mut AppState, session: Session) {
    into_drawer(state, |state| show(state, session, ""));
    if let Some(drawer) = &mut state.run_drawer {
        drawer.tab = RunDrawerTab::Transcript;
    }
}
