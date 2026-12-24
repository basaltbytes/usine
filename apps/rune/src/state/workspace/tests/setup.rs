//! Tabs while the instance needs its setup.

use usine_rune_core::api::types::SetupStateView;

use super::*;
use crate::state::PendingConnectionSwitch;

pub(super) fn needs_setup() -> BackendEvent {
    let mut state = AppState::new("/tmp/usine-setup-test".into(), None);
    scene("setup", &mut state);
    let overview = state.overview.expect("an Overview");
    assert!(overview.is_needs_setup());
    BackendEvent::OverviewLoaded(overview)
}

fn ready(rt: &Runtime<AppState>) -> BackendEvent {
    BackendEvent::OverviewLoaded(rt.state.overview.clone().expect("an Overview"))
}

fn middle_click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.button_down(x, y, PointerButton::Middle);
    rt.button_up(x, y, PointerButton::Middle);
    settle(rt);
}

/// Catches unsaved edits that a short time without a setup deletes, also when the setup page opens
/// an editor of its own.
#[test]
fn unsaved_edits_return_after_the_setup() {
    let (mut rt, _rx) = open("tabs-unsaved", 860.0, |_| {});
    let before = pages(&rt.state);
    let edits = rt.state.entity_editor.form_value.clone();
    let ready = ready(&rt);

    apply(&mut rt, needs_setup());
    assert_eq!(pages(&rt.state), [Route::Setup]);
    apply(
        &mut rt,
        BackendEvent::SetupLoaded {
            setup: SetupStateView {
                raw: json!({"_tag": "Ready", "problems": []}),
            },
            providers: None,
            runtime_running: Some(false),
        },
    );
    assert_eq!(rt.state.entity_editor.kind, "settings");

    apply(&mut rt, ready);
    assert_eq!(pages(&rt.state), before);
    assert_eq!(rt.state.route, Route::Overview);
    press(&mut rt, shortcut('1'));
    assert!(rt.state.tab_unsaved(rt.state.workspace.selected()));
    assert_eq!(rt.state.entity_editor.form_value, edits);
    assert!(on_screen(&rt, "Ship small, reviewed changes."));
}

/// Catches a second tab during the setup, from a command or from the pointer.
#[test]
fn every_page_of_the_setup_opens_in_its_one_tab() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    press(&mut rt, shortcut('1'));
    let before = pages(&rt.state);
    let ready = ready(&rt);
    apply(&mut rt, needs_setup());
    assert_eq!(pages(&rt.state), [Route::Setup]);
    assert!(rt.find("tab-new").is_none());

    for call in ["tab.open:nav.overview", "tab.open-behind:nav.overview"] {
        rt.update(|state, tx| assert!(!state.run_command(call, tx), "{call}"));
        settle(&mut rt);
        assert_eq!(pages(&rt.state), [Route::Setup], "{call}");
    }
    primary_click(&mut rt, "nav-overview");
    assert_eq!(pages(&rt.state), [Route::Overview]);
    apply(&mut rt, needs_setup());
    middle_click(&mut rt, "nav-overview");
    assert_eq!(rt.state.workspace.len(), 1);

    apply(&mut rt, ready);
    assert_eq!(pages(&rt.state), before);
}

/// Catches a refused save that is lost, or that marks the editor of the setup.
#[test]
fn a_save_refused_during_the_setup_shows_in_the_tab_that_sent_it() {
    const REFUSAL: &str = "The disk of the instance is full";
    let (mut rt, _rx) = open("agent-detail-unsaved", 860.0, |_| {});
    click(&mut rt, "entity-save-agent-coding-agent");
    let save = rt.state.entity_editor.save_id.clone();
    assert!(save.is_some());
    click(&mut rt, "nav-overview");
    let ready = ready(&rt);

    apply(&mut rt, needs_setup());
    apply(
        &mut rt,
        BackendEvent::ConfigurationEntitySaved {
            kind: "agent".to_owned(),
            identifier: "coding-agent".to_owned(),
            save,
            result: Err(ConfigurationWriteError::Other {
                status: Some(500),
                code: None,
                message: REFUSAL.to_owned(),
            }),
        },
    );
    assert!(rt.state.entity_editor.write_error.is_none());
    apply(&mut rt, ready);
    press(&mut rt, shortcut('1'));

    assert_eq!(rt.state.route, coding_agent());
    let error = rt.state.entity_editor.write_error.as_ref();
    assert_eq!(error.map(ConfigurationWriteError::message), Some(REFUSAL));
}

/// Catches a connection switch that drops the edits of another tab, or those that no tab of the
/// strip shows.
#[test]
fn a_connection_switch_asks_about_the_edits_of_every_tab() {
    for in_setup in [false, true] {
        switch_beside_edits(in_setup);
    }
}

fn switch_beside_edits(in_setup: bool) {
    let (mut rt, mut rx) = open("tabs-unsaved", 860.0, |_| {});
    if in_setup {
        apply(&mut rt, needs_setup());
    }
    sent(&mut rx);
    let switches = |rx: &mut UnboundedReceiver<AppCommand>| {
        let sent = sent(rx).into_iter();
        sent.filter(|cmd| matches!(cmd, AppCommand::SelectConnection { .. }))
            .count()
    };
    let switch = PendingConnectionSwitch::SelectConnection {
        id: "two".to_owned(),
    };

    let request = |rt: &mut Runtime<AppState>| {
        rt.update(|state, _| state.request_connection_switch(switch.clone()));
        settle(rt);
    };
    request(&mut rt);
    assert_eq!(switches(&mut rx), 0);
    click(&mut rt, "leave-guard-stay-btn");
    let shown = if in_setup {
        Route::Setup
    } else {
        coding_agent()
    };
    assert_eq!(rt.state.route, shown);
    request(&mut rt);
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(switches(&mut rx), 1);
}

/// Catches two settings tabs, or edits lost to a page that was opened during the setup.
#[test]
fn edits_wait_until_the_settings_page_of_the_setup_is_left() {
    let (mut rt, _rx) = open("tabs-unsaved", 860.0, |_| {});
    let edits = rt.state.entity_editor.form_value.clone();
    let ready = ready(&rt);
    apply(&mut rt, needs_setup());
    rt.update(|state, _| state.navigate(Route::Members));
    apply(&mut rt, ready);
    assert_eq!(pages(&rt.state), [Route::Members]);

    click(&mut rt, "nav-overview");
    assert_eq!(pages(&rt.state), [coding_agent(), Route::Overview]);
    assert_eq!(rt.state.entity_editor.form_value, edits);
    assert!(rt.state.entity_editor.dirty);
}
