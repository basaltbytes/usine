use rune::{Key, KeyEvent, Runtime, TextEdit};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::commands::{AppCommand, BackendEvent, InterveneKind, ServerPhase};

use crate::state::AppState;
use crate::ui::scenes::message::{applied, session_event};
use crate::ui::tests::shortcut;
use crate::ui::tests_layout::{accessibility_node, mount_scene};

/// The states that the web app reads too.
const CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/core/test/fixtures/run-message-box.json"
));
const SIZE: (f32, f32) = (1360.0, 860.0);
const BUTTONS: [&str; 3] = ["pause", "resume", "send"];

type Sent = UnboundedReceiver<AppCommand>;

fn settle(rt: &mut Runtime<AppState>) {
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

fn press(rt: &mut Runtime<AppState>, key: KeyEvent) {
    rt.key(key);
    settle(rt);
}

fn shows(rt: &Runtime<AppState>, text: &str) -> bool {
    rt.elements()
        .iter()
        .any(|el| el.text.as_deref() == Some(text))
}

fn cases() -> Value {
    serde_json::from_str(CASES).expect("the shared cases")
}

fn text(value: &Value) -> &str {
    value.as_str().expect("a text")
}

/// The session of `case` on its page, with `draft` in the box.
fn mount(scene: &str, case: &Value, draft: &str) -> (Runtime<AppState>, Sent) {
    let (rt, mut rx) = mount_scene(scene, SIZE, |state| {
        let run = state.active_run.as_mut().expect("a run");
        run.composer_input = TextEdit::new(draft);
        let detail = run.detail.as_mut().expect("its detail");
        detail.transcript = vec![session_event(1, "53:10", "SessionStarted", json!({}))];
        let events = case["transcript"].as_array().expect("a transcript");
        detail
            .transcript
            .extend(events.iter().zip(2..).map(|(entry, sequence)| {
                let event = &entry["event"];
                if event.is_null() {
                    let action = entry["applied"].clone();
                    applied(sequence, "54:00", action, entry["state"].clone())
                } else {
                    session_event(sequence, "54:00", text(&event["_tag"]), event.clone())
                }
            }));
    });
    while rx.try_recv().is_ok() {}
    (rt, rx)
}

fn button(rt: &Runtime<AppState>) -> Option<(String, String)> {
    let mut shown = BUTTONS
        .map(|name| format!("session-composer-{name}"))
        .into_iter()
        .filter_map(|key| {
            rt.find(&key)?;
            let node = accessibility_node(rt, &key);
            let name = node["name"].as_str().unwrap_or_else(|| panic!("{node}"));
            Some((key, name.to_owned()))
        });
    let first = shown.next();
    assert!(shown.next().is_none(), "one button at a time");
    first
}

fn requests(rx: &mut Sent) -> Value {
    let mut sent = Vec::new();
    while let Ok(command) = rx.try_recv() {
        if let AppCommand::Intervene { action, .. } = command {
            sent.extend(action.requests());
        }
    }
    serde_json::to_value(sent).expect("the requests")
}

/// Catches a button that doesn't follow the session, a message or a resume that leaves the run
/// waiting under a Hold, a resume that returns a reply as the report, and a box that differs between
/// the page, the drawer, and the web app.
#[test]
fn one_button_follows_the_session() {
    let cases = cases();
    for scene in ["run-message-working", "run-message-drawer"] {
        for case in cases["cases"].as_array().expect("cases") {
            let name = text(&case["name"]);
            for (field, draft) in [("empty", ""), ("text", text(&cases["draft"]))] {
                let context = format!("{scene}, a session that {name}, {field}");
                let (mut rt, mut rx) = mount(scene, case, draft);
                let expected = &case[field];
                let shown = button(&rt);
                let Some(label) = expected["button"].as_str() else {
                    assert!(rt.find("session-composer").is_none(), "{context}");
                    continue;
                };
                let (key, shown) = shown.unwrap_or_else(|| panic!("{context}: no button"));
                assert_eq!(shown, label, "{context}");
                if let Some(status) = case["status"].as_str() {
                    assert!(shows(&rt, status), "{context}: {status}");
                }
                click(&mut rt, &key);
                assert_eq!(requests(&mut rx), expected["sends"], "{context}");
            }
        }
    }
}

/// Catches a key that sends the draft, or that stops working while the box has one.
#[test]
fn the_key_pauses_and_resumes_also_over_a_draft() {
    let cases = cases();
    for case in cases["cases"].as_array().expect("cases") {
        if case["empty"].is_null() {
            continue;
        }
        let (mut rt, mut rx) = mount("run-message-working", case, "Not yet");
        click(&mut rt, "session-composer-input");
        press(&mut rt, shortcut('.'));
        assert_eq!(
            requests(&mut rx),
            case["empty"]["sends"],
            "{}",
            case["name"]
        );
    }
}

/// Catches Enter on an empty box, which would pause the agent.
#[test]
fn enter_sends_only_a_text() {
    let cases = cases();
    let works = &cases["cases"][0];
    for (draft, sends) in [
        ("   ", json!([])),
        ("Go on", json!([{ "_tag": "Steer", "message": "Go on" }])),
    ] {
        let (mut rt, mut rx) = mount("run-message-working", works, draft);
        click(&mut rt, "session-composer-input");
        press(&mut rt, KeyEvent::from(Key::Enter));
        assert_eq!(requests(&mut rx), sends, "{draft:?}");
    }
}

fn answer(rt: &mut Runtime<AppState>, error: Option<&str>) {
    let run = rt.state.active_run.as_ref().expect("a run").id.clone();
    let event = BackendEvent::InterveneFinished {
        run_id: run,
        attempt_id: crate::ui::scenes::message::ATTEMPT.to_owned(),
        clear_draft: true,
        error: error.map(ToOwned::to_owned),
    };
    rt.update(|state, tx| state.apply_backend_event(event, tx));
}

fn read(rt: &mut Runtime<AppState>) {
    let detail = rt
        .state
        .active_run
        .as_ref()
        .and_then(|run| run.detail.clone());
    let event = BackendEvent::RunLoaded {
        detail: detail.expect("its detail"),
        append_tail: true,
        prepend_earlier: false,
        earlier_attempt_id: None,
    };
    rt.update(|state, tx| state.apply_backend_event(event, tx));
}

/// Catches the second press of a double click on **Send**, which would pause the agent, because
/// **Pause** takes the place of **Send**.
#[test]
fn a_double_click_on_send_pauses_nothing() {
    let cases = cases();
    let (mut rt, mut rx) = mount("run-message-working", &cases["cases"][0], "Go on");
    click(&mut rt, "session-composer-send");
    answer(&mut rt, None);
    let run = rt.state.active_run.as_ref().expect("a run");
    assert_eq!(run.composer_input.text, "");
    read(&mut rt);
    rt.frame(0.1);
    assert_eq!(requests(&mut rx).as_array().map(Vec::len), Some(1));
    click(&mut rt, "session-composer-pause");
    assert_eq!(requests(&mut rx), json!([]));
    rt.frame(1.0);
    click(&mut rt, "session-composer-pause");
    assert_eq!(requests(&mut rx), json!([{ "_tag": "Interrupt" }]));
}

/// Catches a second request while the page still shows the session from before the first one.
#[test]
fn the_button_waits_for_the_read_after_a_request() {
    let cases = cases();
    let (mut rt, mut rx) = mount("run-message-working", &cases["cases"][0], "");
    let interrupt = json!([{ "_tag": "Interrupt" }]);
    click(&mut rt, "session-composer-pause");
    assert_eq!(requests(&mut rx), interrupt);
    answer(&mut rt, None);
    rt.frame(1.0);
    click(&mut rt, "session-composer-pause");
    assert_eq!(requests(&mut rx), json!([]));
    read(&mut rt);
    rt.frame(1.0);
    click(&mut rt, "session-composer-pause");
    assert_eq!(requests(&mut rx), interrupt);
}

/// Catches a refused message that is lost, or a box that stays blocked after the refusal.
#[test]
fn a_refused_message_stays_in_the_box_with_the_reason() {
    let cases = cases();
    let (mut rt, mut rx) = mount("run-message-working", &cases["cases"][0], "Go on");
    click(&mut rt, "session-composer-send");
    answer(&mut rt, Some("This attempt is no longer running"));
    rt.frame(1.0);
    assert!(shows(&rt, "This attempt is no longer running"));
    requests(&mut rx);
    click(&mut rt, "session-composer-send");
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::Intervene { action: InterveneKind::Message { text, .. }, .. }) if text == "Go on"
    ));
}

/// Catches a box that waits forever for an answer that was lost with the connection.
#[test]
fn a_lost_connection_gives_the_box_back() {
    let cases = cases();
    let (mut rt, mut rx) = mount("run-message-working", &cases["cases"][0], "Go on");
    click(&mut rt, "session-composer-send");
    assert_eq!(requests(&mut rx).as_array().map(Vec::len), Some(1));
    for phase in [ServerPhase::Reconnecting, ServerPhase::Ready] {
        let mut server = rt.state.server.clone();
        server.phase = phase;
        let event = BackendEvent::ServerStatusChanged(server);
        rt.update(|state, tx| state.apply_backend_event(event, tx));
        rt.frame(1.0);
    }
    assert!(shows(
        &rt,
        "Connection lost. Check the transcript before you send again."
    ));
    click(&mut rt, "session-composer-send");
    let again = json!([{ "_tag": "Steer", "message": "Go on" }]);
    assert_eq!(requests(&mut rx), again);
}
