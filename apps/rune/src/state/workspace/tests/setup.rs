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

/// The answer of an instance whose setup only has to be activated.
fn setup_loaded() -> BackendEvent {
    BackendEvent::SetupLoaded {
        setup: SetupStateView {
            raw: json!({"_tag": "Ready", "problems": []}),
        },
        providers: None,
        runtime_running: Some(false),
    }
}

fn worker() -> Route {
    Route::WorkerDetail {
        worker: "eu-hetzner-1".to_owned(),
    }
}

/// The answer to the pending save of the settings.
fn settings_saved(state: &AppState) -> BackendEvent {
    BackendEvent::ConfigurationEntitySaved {
        kind: "settings".to_owned(),
        identifier: "instance".to_owned(),
        save: Some(state.entity_editor.save_id.clone().expect("a save")),
        result: Ok(serde_json::from_value(json!({"number": 43})).expect("a revision")),
    }
}

/// The settings of the instance, for the editor of the setup page.
fn settings_loaded() -> BackendEvent {
    let mut state = AppState::new("/tmp/usine-settings-test".into(), None);
    scene("instance-settings", &mut state);
    let mut entity = state.entity_editor.entity.expect("the settings");
    entity.value = json!({"version": 2, "settings": {}});
    BackendEvent::ConfigurationEntityLoaded {
        kind: "settings".to_owned(),
        identifier: "instance".to_owned(),
        result: Ok(entity),
    }
}

pub(super) fn middle_click(rt: &mut Runtime<AppState>, key: &str) {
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
    apply(&mut rt, setup_loaded());
    assert_eq!(rt.state.entity_editor.kind, "settings");

    apply(&mut rt, ready);
    assert_eq!(pages(&rt.state), before);
    assert_eq!(rt.state.route, Route::Overview);
    press(&mut rt, shortcut('1'));
    assert!(rt.state.tab_unsaved(rt.state.workspace.selected()));
    assert_eq!(rt.state.entity_editor.form_value, edits);
    assert!(on_screen(&rt, "Ship small, reviewed changes."));
}

/// Catches the edits of the setup page that are lost when another client completes the setup, alone
/// or together with the edits of a tab.
#[test]
fn the_setup_page_stays_until_its_edits_are_saved_or_discarded() {
    for (scene, end) in [
        ("tabs-unsaved", "save"),
        ("tabs-unsaved", "discard"),
        ("tabs", "leave"),
    ] {
        let (mut rt, _rx) = open(scene, 1200.0, |_| {});
        let (before, shown) = (pages(&rt.state), rt.state.route.clone());
        let edits = rt.state.entity_editor.form_value.clone();
        let ready = ready(&rt);
        apply(&mut rt, needs_setup());
        apply(&mut rt, setup_loaded());
        apply(&mut rt, settings_loaded());
        click(&mut rt, "instance-supervisor-enabled");
        assert!(rt.state.entity_editor.dirty);
        let supervisor = rt.state.entity_editor.form_value.clone();
        assert!(supervisor["settings"]["supervisor"].is_object());

        apply(&mut rt, ready);
        assert_eq!(pages(&rt.state), [Route::Setup], "{end}");
        assert_eq!(rt.state.entity_editor.form_value, supervisor);
        assert!(rt.find("instance-supervisor-enabled").is_some());

        match end {
            "save" => {
                click(&mut rt, "entity-save-settings-instance");
                assert_eq!(pages(&rt.state), [Route::Setup], "while it saves");
                let saved = settings_saved(&rt.state);
                apply(&mut rt, saved);
            }
            "discard" => click(&mut rt, "entity-discard-settings-instance"),
            _ => {
                click(&mut rt, "nav-overview");
                assert_eq!(rt.state.route, Route::Setup);
                click(&mut rt, "leave-guard-discard-btn");
            }
        }
        assert_eq!(pages(&rt.state), before, "{end}");
        if scene == "tabs-unsaved" {
            assert_eq!(rt.state.route, shown);
            press(&mut rt, shortcut('1'));
            assert_eq!(rt.state.entity_editor.form_value, edits, "{end}");
            assert!(rt.state.entity_editor.dirty);
        } else {
            assert_eq!(rt.state.route, Route::Overview);
        }
    }
}

/// Catches a page, or its place, that the setup takes from the tab that was selected.
#[test]
fn the_tabs_return_in_their_order_with_the_selected_page() {
    let (mut rt, mut rx) = open("tabs", 860.0, |_| {});
    start(&mut rt, "one", WorkspaceMemory::default());
    let (before, shown) = (pages(&rt.state), rt.state.route.clone());
    assert!(matches!(shown, Route::TaskDetail { number: 142, .. }));
    let ready = ready(&rt);

    apply(&mut rt, needs_setup());
    assert_eq!(pages(&rt.state), [Route::Setup]);
    apply(&mut rt, ready.clone());
    assert_eq!(pages(&rt.state), before);
    assert_eq!(rt.state.route, shown);
    let memory = saves(&mut rx).pop().expect("a save");
    let tabs = &memory.get("one").expect("the tabs").panes[0].tabs;
    assert_eq!(tabs[2]["visits"][0]["number"], json!(142));

    // A page that the operator opened during the setup stays on screen, beside that tab.
    apply(&mut rt, needs_setup());
    run(&mut rt, "worker.open:eu-hetzner-1");
    apply(&mut rt, ready);
    let mut with_worker = before;
    with_worker.insert(3, worker());
    assert_eq!(pages(&rt.state), with_worker);
    assert_eq!(rt.state.route, worker());
}

/// Catches a check of a name that never ends, because its answer came during the setup.
#[test]
fn the_check_of_a_name_ends_in_the_tab_that_asked() {
    let (mut rt, mut rx) = open("agents", 860.0, |_| {});
    click(&mut rt, "agents-new-button");
    click(&mut rt, "create-entity-name-agent");
    rt.paste("beta");
    settle(&mut rt);
    click(&mut rt, "create-entity-continue-agent");
    let asked = |cmd: &AppCommand| matches!(cmd, AppCommand::ProbeConfigurationEntity { .. });
    assert!(sent(&mut rx).iter().any(asked));
    run(&mut rt, "tab.open:nav.overview");
    let ready = ready(&rt);

    apply(&mut rt, needs_setup());
    apply(
        &mut rt,
        BackendEvent::ConfigurationEntityProbed {
            kind: "agent".to_owned(),
            identifier: "beta".to_owned(),
            result: Err("Connection reset".to_owned()),
        },
    );
    apply(&mut rt, ready);
    press(&mut rt, shortcut('1'));
    assert_eq!(rt.state.route, Route::Agents);
    assert!(on_screen(&rt, "Connection reset"));
    click(&mut rt, "create-entity-continue-agent");
    assert!(
        sent(&mut rx).iter().any(asked),
        "the name can be checked again"
    );
}

/// Catches a second tab during the setup, from a command, a key, the palette, or the pointer.
#[test]
fn every_page_of_the_setup_opens_in_its_one_tab() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let last = pages(&rt.state).pop().expect("a page");
    run(&mut rt, "tab.close:5");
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
    press(&mut rt, shortcut('t'));
    assert!(!rt.state.palette_open);
    press(&mut rt, shifted('t'));
    assert_eq!(pages(&rt.state), [Route::Setup]);
    press(&mut rt, shortcut('k'));
    assert!(rt.state.palette_open);
    for title in ["New tab", "Reopen closed tab"] {
        rt.state.palette_query = TextEdit::new(title.to_lowercase());
        rt.invalidate();
        settle(&mut rt);
        assert!(!on_screen(&rt, title), "{title}");
    }
    press(&mut rt, shortcut('k'));
    primary_click(&mut rt, "nav-overview");
    assert_eq!(pages(&rt.state), [Route::Overview]);
    apply(&mut rt, needs_setup());
    middle_click(&mut rt, "nav-overview");
    assert_eq!(rt.state.workspace.len(), 1);

    apply(&mut rt, ready);
    assert_eq!(pages(&rt.state), before);
    press(&mut rt, shifted('t'));
    assert_eq!(rt.state.route, last);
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
        rt.update(|state, tx| state.request_connection_switch(switch.clone(), tx));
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

/// Catches two settings tabs, edits lost to a page that was opened during the setup, and a save that
/// leaves out the tabs that still wait.
#[test]
fn edits_wait_until_the_settings_page_of_the_setup_is_left() {
    let (mut rt, mut rx) = open("tabs-unsaved", 860.0, |_| {});
    start(&mut rt, "one", WorkspaceMemory::default());
    let edits = rt.state.entity_editor.form_value.clone();
    let ready = ready(&rt);
    apply(&mut rt, needs_setup());
    run(&mut rt, "worker.open:eu-hetzner-1");
    saves(&mut rx);
    apply(&mut rt, ready);
    assert_eq!(pages(&rt.state), [worker()]);
    rt.frame(10.0);
    rt.state.save_workspace();
    assert!(saves(&mut rx).is_empty(), "while the tabs wait");

    click(&mut rt, "nav-overview");
    assert_eq!(pages(&rt.state), [coding_agent(), Route::Overview]);
    assert_eq!(rt.state.entity_editor.form_value, edits);
    assert!(rt.state.entity_editor.dirty);
    let memory = saves(&mut rx).pop();
    assert!(memory.is_none_or(|memory| memory.get("one").expect("tabs").panes[0].tabs.len() == 2));
}
