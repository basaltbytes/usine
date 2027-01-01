//! The header of a run through the mounted window.

use rune::{Key, KeyEvent, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::BrainOptionView;
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::commands::ids;
use crate::state::{AppState, OutlineSelection, RunDrawerTab};
use crate::ui::tests_layout::{accessibility_node, mount_scene};

const SIZE: (f32, f32) = (1360.0, 860.0);
const RUN: &str = "03c77952-6c1e-4d0e-9f0e-7d6d3c1f0a11";

/// The scene of the page, that of the drawer, and the prefix of their keys.
const PLACES: [(&str, &str); 2] = [
    ("run-header", "run-page"),
    ("run-drawer-header", "run-drawer"),
];

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// Passes `seconds` without input, frame by frame, so that timers fire on the way.
fn wait(rt: &mut Runtime<AppState>, seconds: f64) {
    for _ in 0..(seconds * 60.0).ceil() as usize {
        rt.frame(1.0 / 60.0);
    }
}

fn press(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn cancels(sent: &mut UnboundedReceiver<AppCommand>) -> usize {
    std::iter::from_fn(|| sent.try_recv().ok())
        .filter(|command| {
            matches!(command, AppCommand::RunAction { run_id, action: RunActionKind::Cancel }
                if run_id == RUN)
        })
        .count()
}

/// The words on screen under the element with the key `key`.
fn words(rt: &Runtime<AppState>, key: &str) -> Vec<String> {
    let under = |path: &str| path.split('/').any(|part| part == key);
    let shown = rt.elements().into_iter().filter(|el| !el.exiting);
    shown
        .filter(|el| under(&el.path))
        .filter_map(|el| el.text)
        .collect()
}

fn entry(rt: &Runtime<AppState>, prefix: &str) -> Option<String> {
    words(rt, &format!("{prefix}-more-cancel")).pop()
}

/// Catches a first press that cancels a run, a double click that does, and a confirmation that
/// does nothing.
#[test]
fn a_run_is_canceled_by_the_second_press_and_not_by_a_double_click() {
    for (scene, prefix) in PLACES {
        let (mut rt, mut sent) = mount_scene(&format!("{scene}-menu"), SIZE, |_| {});
        let cancel = format!("{prefix}-more-cancel");
        assert_eq!(entry(&rt, prefix).as_deref(), Some("Cancel run"));
        rt.click(&cancel);
        rt.frame(1.0 / 60.0);
        rt.click(&cancel);
        rt.frame(1.0 / 60.0);
        assert_eq!(entry(&rt, prefix).as_deref(), Some("Confirm cancel"));
        assert_eq!(cancels(&mut sent), 0, "{scene}: a double click");

        wait(&mut rt, 0.6);
        click(&mut rt, &cancel);
        assert_eq!(cancels(&mut sent), 1, "{scene}");
        assert_eq!(entry(&rt, prefix), None, "{scene}: the menu closes");
        let state = words(&rt, &format!("{prefix}-state"));
        assert_eq!(state[0], "Canceling…", "{scene}");
    }
}

/// Catches a question that is still open when the menu opens again, so that one press cancels.
#[test]
fn escape_a_press_elsewhere_and_leaving_the_menu_take_the_question_back() {
    for (scene, prefix) in PLACES {
        let (mut rt, mut sent) = mount_scene(&format!("{scene}-menu"), SIZE, |_| {});
        let cancel = format!("{prefix}-more-cancel");
        let more = format!("{prefix}-actions-more");

        click(&mut rt, &cancel);
        press(&mut rt, Key::Escape);
        assert_eq!(entry(&rt, prefix), None, "{scene}: Escape closes");
        click(&mut rt, &more);
        assert_eq!(entry(&rt, prefix).as_deref(), Some("Cancel run"));

        click(&mut rt, &cancel);
        rt.pointer_down(700.0, 700.0);
        rt.pointer_up(700.0, 700.0);
        rt.settle_all();
        click(&mut rt, &more);
        assert_eq!(entry(&rt, prefix).as_deref(), Some("Cancel run"));

        click(&mut rt, &cancel);
        assert_eq!(entry(&rt, prefix).as_deref(), Some("Confirm cancel"));
        rt.pointer_move(700.0, 700.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(
            entry(&rt, prefix).as_deref(),
            Some("Cancel run"),
            "{scene}: the pointer left, and the menu stays open"
        );
        assert_eq!(cancels(&mut sent), 0, "{scene}");
    }
}

/// Catches a shortcut that cancels at once, or that opens the menu on another entry, so that Enter
/// opens GitHub instead of canceling. Enter that is held down answers nothing.
#[test]
fn the_cancel_command_opens_the_menu_at_the_question() {
    for (scene, prefix) in PLACES {
        let (mut rt, mut sent) = mount_scene(&format!("{scene}-running"), SIZE, |_| {});
        rt.update(|state, tx| assert!(state.run_command(ids::RUN_CANCEL, tx)));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(entry(&rt, prefix).as_deref(), Some("Confirm cancel"));
        let focused = rt.elements().into_iter().find(|el| el.focused);
        let focused = focused.and_then(|el| el.key);
        assert_eq!(focused, Some(format!("{prefix}-more-cancel")));

        // Enter in the palette ran the command, and is still down when the menu opens.
        rt.key(KeyEvent::from(Key::Enter));
        for _ in 0..4 {
            wait(&mut rt, 0.2);
            rt.repeat_key(KeyEvent::from(Key::Enter));
        }
        rt.frame(1.0 / 60.0);
        assert_eq!(cancels(&mut sent), 0, "{scene}: held down");
        rt.key_up(KeyEvent::from(Key::Enter));
        press(&mut rt, Key::Enter);
        assert_eq!(cancels(&mut sent), 1, "{scene}");
    }
}

/// Catches a control that copies the short ID, or that says so when the system refused.
#[test]
fn each_control_copies_the_whole_id_and_says_so_for_a_moment() {
    let from_menu = |rt: &mut Runtime<AppState>| {
        click(rt, "run-page-actions-more");
        rt.click("run-page-more-copy-id");
    };
    let from_breadcrumb = |rt: &mut Runtime<AppState>| {
        rt.click("breadcrumb-run-id");
    };
    type Copy = fn(&mut Runtime<AppState>);
    // With tabs, the path has only the pages above the run.
    let places: [(Copy, &str, bool); 3] = [
        (from_menu, "run-page-more-copy-id", false),
        (from_menu, "run-page-more-copy-id", true),
        (from_breadcrumb, "breadcrumb-run-id", false),
    ];
    for (copy, control, tabs) in places {
        let (mut rt, _sent) = mount_scene("run-header-running", SIZE, |state| {
            if tabs {
                state.show_tabs();
            }
        });
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        copy(&mut rt);
        wait(&mut rt, 0.2);
        assert_eq!(clipboard.text().expect("copied").as_str(), RUN);
        assert!(rt.state.just_copied(control), "{control}");
        if control == "run-page-more-copy-id" {
            assert_eq!(words(&rt, control), ["Copied"], "the menu stays open");
        }
        wait(&mut rt, 1.6);
        assert!(!rt.state.just_copied(control), "{control}");
    }
}

/// Catches a waiting run without its reason or its button, and a reason that opens nothing.
#[test]
fn a_waiting_run_shows_who_asks_and_opens_the_trigger() {
    for (scene, prefix) in PLACES {
        let (mut rt, mut sent) = mount_scene(&format!("{scene}-approval"), SIZE, |_| {});
        let reason = format!("{prefix}-approval-reason");
        assert_eq!(
            words(&rt, &reason),
            ["ready-for-agent added by usine-supervisor"]
        );
        assert!(rt.find(&format!("{prefix}-worker")).is_none(), "{scene}");
        click(&mut rt, &reason);
        match prefix {
            "run-page" => assert_eq!(
                rt.state.active_run.as_ref().unwrap().selection,
                Some(OutlineSelection::Event)
            ),
            _ => assert_eq!(
                rt.state.run_drawer.as_ref().unwrap().tab,
                RunDrawerTab::Trigger
            ),
        }
        let decision = words(&rt, "run-approval-decision");
        assert_eq!(decision[..2], ["Approval", "Required"], "{scene}");

        while sent.try_recv().is_ok() {}
        click(&mut rt, &format!("{prefix}-action-approve"));
        let approved = std::iter::from_fn(|| sent.try_recv().ok()).any(|command| {
            matches!(command, AppCommand::RunAction { run_id, action: RunActionKind::Approve }
                if run_id == RUN)
        });
        assert!(approved, "{scene}");
    }
}

/// Catches a run that needed no approval and says so in its header.
#[test]
fn a_run_that_needed_no_approval_says_nothing_about_it() {
    let (rt, _sent) = mount_scene("run-header-approval", SIZE, |state| {
        let run = state
            .active_run
            .as_mut()
            .and_then(|run| run.detail.as_mut());
        let run = &mut run.expect("detail").run;
        run.state = "Queued".into();
        run.approval_decision.as_mut().expect("decision").required = false;
    });
    assert!(rt.find("run-page-approval-reason").is_none());
    assert!(!words(&rt, "run-page-header").join(" ").contains("pproval"));
}

/// Catches an action that moved to a place where the operator doesn't find it.
#[test]
fn a_failed_run_keeps_every_action_within_reach_in_the_drawer() {
    let (mut rt, _sent) = mount_scene("run-drawer-header-failed", SIZE, |_| {});
    assert!(rt.find("run-drawer-action-retry").is_some());
    assert!(rt.find("run-drawer-action-edit-retry").is_none());
    click(&mut rt, "run-drawer-actions-more");
    for entry in ["edit-retry", "resolve", "open-issue", "copy-id"] {
        assert!(
            rt.find(&format!("run-drawer-more-{entry}")).is_some(),
            "{entry}"
        );
    }
    assert_eq!(entry(&rt, "run-drawer"), None, "it isn't running");
    click(&mut rt, "run-drawer-more-edit-retry");
    assert!(rt.find("run-drawer-edit-form").is_some());
}

/// Catches a pull request that the header has twice, or nowhere.
#[test]
fn the_pull_request_is_a_button_once_the_work_is_done_and_a_fact_before() {
    for (moment, button, url) in [
        ("succeeded", true, "https://github.com/acme/usine/pull/2048"),
        ("review", false, "https://github.com/acme/usine/pull/2035"),
    ] {
        let (mut rt, _sent) = mount_scene(&format!("run-header-{moment}"), SIZE, |_| {});
        let keys = ["run-page-pull-request", "run-page-action-pull-request"];
        let (shown, hidden) = if button { (1, 0) } else { (0, 1) };
        assert!(rt.find(keys[hidden]).is_none(), "{moment}");
        click(&mut rt, keys[shown]);
        assert_eq!(rt.take_url_requests(), [url], "{moment}");
    }
}

/// Catches a card that flashes under a pointer that only passes, that closes on the way into it,
/// or that stays after the pointer left.
#[test]
fn the_card_of_the_state_opens_after_a_rest_and_lets_the_pointer_in() {
    let (mut rt, _sent) = mount_scene("run-header-reconnecting", SIZE, |_| {});
    let state = rt.find("run-page-state").expect("state");
    let shown = |rt: &Runtime<AppState>| !words(rt, "run-page-state-card-card").is_empty();
    rt.pointer_move(state.0, state.1);
    wait(&mut rt, 0.1);
    assert!(!shown(&rt), "too soon");
    wait(&mut rt, 0.3);
    assert!(shown(&rt));
    let copy = rt.find("run-page-card-copy-id").expect("in the card");
    rt.pointer_move(copy.0, copy.1);
    wait(&mut rt, 0.5);
    assert!(shown(&rt), "in the card");
    rt.pointer_move(1000.0, 700.0);
    wait(&mut rt, 0.5);
    assert!(!shown(&rt));
}

/// Catches a card that only the pointer opens, and Escape that closes the drawer under it.
#[test]
fn the_keyboard_opens_the_card_and_escape_closes_only_the_card() {
    let (mut rt, _sent) = mount_scene("run-drawer-header-running", SIZE, |_| {});
    rt.update(|_, tx| tx.focus("run-drawer-state", true));
    wait(&mut rt, 0.5);
    assert!(rt.find("run-drawer-card-copy-id").is_some());
    press(&mut rt, Key::Escape);
    wait(&mut rt, 0.5);
    assert!(rt.find("run-drawer-card-copy-id").is_none());
    assert!(rt.state.run_drawer.is_some());
}

/// Catches a time that counts from the first attempt, and one that goes on after the end.
#[test]
fn the_state_has_the_time_of_the_newest_attempt() {
    for (moment, state) in [
        ("second-attempt", "Running, 14m"),
        ("failed", "Failed, 22m"),
        ("approval", "Waiting for approval"),
    ] {
        let (rt, _sent) = mount_scene(&format!("run-header-{moment}"), SIZE, |_| {});
        assert_eq!(accessibility_node(&rt, "run-page-state")["name"], state);
    }
}

/// Catches a warning that went with the time of the last update.
#[test]
fn the_header_says_when_live_updates_stopped_and_nothing_while_they_work() {
    let (mut rt, _sent) = mount_scene("run-header-running", SIZE, |_| {});
    assert!(rt.find("refresh-status").is_none());
    rt.state.sse_live = false;
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let warning = words(&rt, "refresh-status").join("");
    assert!(
        warning.starts_with("Live updates disconnected"),
        "{warning}"
    );
}

/// Catches tokens that open nothing, and a cost that only the breakdown has.
#[test]
fn the_tokens_open_their_breakdown_and_have_the_cost_as_tooltip() {
    let (mut rt, _sent) = mount_scene("run-header-running", SIZE, |_| {});
    let tokens = "run-page-usage-trigger";
    let elements = rt.elements();
    let fact = elements.iter().find(|el| el.key.as_deref() == Some(tokens));
    assert_eq!(fact.and_then(|el| el.help.as_deref()), Some("$4.12"));
    click(&mut rt, tokens);
    let shown = words(&rt, "usage-breakdown");
    assert!(
        shown.iter().any(|text| text == "Tokens per pool"),
        "{shown:?}"
    );
}

/// Catches a trigger that lists the labels twice, or that leaves out who set one.
#[test]
fn the_trigger_says_who_set_each_label_the_approval_read() {
    let (rt, _sent) = mount_scene("run-header-approval", SIZE, |state| {
        let run = state.active_run.as_mut().expect("run");
        run.selection = Some(OutlineSelection::Event);
        run.detail.as_mut().expect("detail").event_payload = serde_json::json!({
            "number": 2041, "title": "Restart", "state": "OPEN",
            "url": "https://github.com/acme/usine/issues/2041",
            "labels": { "nodes": [{ "name": "bug" }, { "name": "ready-for-agent" }] }
        });
    });
    let shown = words(&rt, "run-trigger-doc");
    let at = |word: &str| shown.iter().filter(|text| *text == word).count();
    assert_eq!(at("Labels"), 1, "{shown:?}");
    assert_eq!((at("ready-for-agent usine-supervisor"), at("bug")), (1, 1));
}

/// Catches a header that shows the effort by its value instead of its label, or an empty place for
/// an effort that the agent doesn't set.
#[test]
fn the_header_names_the_options_that_the_run_has() {
    for (options, shown) in [
        (
            vec![BrainOptionView::effort("xhigh", "Extra high")],
            "claude-opus-5-6 Extra high",
        ),
        (Vec::new(), "claude-opus-5-6"),
    ] {
        let (rt, _sent) = mount_scene("run-header-running", SIZE, |state| {
            let run = state.active_run.as_mut().expect("a run");
            let detail = run.detail.as_mut().expect("a loaded run");
            detail.run.agent_brain.options.clone_from(&options);
            for attempt in &mut detail.run.attempts {
                attempt.brain.options.clone_from(&options);
            }
        });
        let texts = rt.elements().into_iter().filter_map(|el| el.text);
        let models: Vec<_> = texts.filter(|t| t.starts_with("claude-opus")).collect();
        assert_eq!(models, [shown]);
    }
}
