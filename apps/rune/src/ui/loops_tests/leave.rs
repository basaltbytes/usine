//! Links to a loop that isn't loaded, while the Flow has unsaved edits. The source of that loop
//! takes the place of the Flow, so the operator answers for the edits first.

use rune::Runtime;
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigurationEntityKey, ConfigurationRevisionPage, ConfigurationRevisionSummary,
    ExistingEntityView, FactoryOverview,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::{build_loops_runtime, click_key, project_entity, stored_entity};
use crate::state::{AppState, Route};
use crate::ui::loops::LoopsViewMode;
use crate::ui::tests::run;

const LOOP: &str = "core/implement";
/// A stored loop that waits for a restart. Neither the running configuration nor a read of the
/// project has it.
const PENDING: &str = "core/pending";
const FLOW: &str = "loops-view-switch/segment0";
const LIST: &str = "loops-view-switch/segment1";
const NODE: &str = "flow-loop-node-core/implement";
/// The control that removes the label `blocked` from the trigger, until it's removed.
const BLOCKED: &str = "drawer-trig-without-rm-blocked";
const STAY: &str = "leave-guard-stay-btn";
const DISCARD: &str = "leave-guard-discard-btn";

type Sent = UnboundedReceiver<AppCommand>;

fn press(rt: &mut Runtime<AppState>, key: &str) {
    click_key(rt, key);
    rt.settle_all();
    rt.frame(0.1);
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    rt.settle_all();
    rt.frame(0.1);
}

/// Answers a read of the project, if the app asked for one, with the loops that are loaded. Returns
/// the loops whose source the app asked for before and after the answer.
fn answer_read(rt: &mut Runtime<AppState>, rx: &mut Sent) -> Vec<String> {
    let mut sent: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    let asked = |cmd: &AppCommand| matches!(cmd, AppCommand::FetchFlowProject { project } if project == "core");
    if sent.iter().any(asked) {
        let stored = rt.state.loops_ui.stored_loops.iter();
        let read = BackendEvent::FlowProjectLoaded {
            project: "core".into(),
            error: None,
            head_number: 43,
            project_entity: Some(project_entity(&rt.state)),
            loop_entities: stored
                .map(|(name, (stored, _))| stored_entity("loop", name, stored))
                .collect(),
        };
        apply(rt, read);
    }
    sent.extend(std::iter::from_fn(|| rx.try_recv().ok()));
    let sources = sent.into_iter().filter_map(|cmd| match cmd {
        AppCommand::LoadConfigurationEntity { kind, identifier } if kind == "loop" => {
            Some(identifier)
        }
        _ => None,
    });
    sources.collect()
}

/// Opens the project's history in a tab beside **Loops**, and clicks the link to `core/pending`.
fn follow_history_link(rt: &mut Runtime<AppState>) {
    let Some(FactoryOverview::Ready { web_pages, .. }) = rt.state.overview.as_mut() else {
        panic!("expected a ready factory");
    };
    *web_pages = "all".into();
    rt.update(|s, _| run(s, "nav.project-history:core"));
    let history = &rt.state.history_ui;
    let key = ConfigurationEntityKey::new("loop", PENDING);
    let page = BackendEvent::ConfigurationRevisionsLoaded {
        project: history.project.clone(),
        kind: history.kind_filter.clone(),
        identifier: None,
        before: None,
        result: Ok(ConfigurationRevisionPage {
            revisions: vec![ConfigurationRevisionSummary {
                number: 43,
                actor: Some("ada".into()),
                time: "2026-12-10T17:48:00Z".into(),
                message: None,
                entities: vec![key.clone()],
                existing: vec![ExistingEntityView {
                    key,
                    project: Some("core".into()),
                }],
            }],
            next_before: None,
        }),
    };
    apply(rt, page);
    let mut links = rt.elements().into_iter();
    let link = links.find(|el| el.label.as_deref() == Some("Open loop: core/pending"));
    press(rt, &link.expect("a link to the loop").path);
}

/// Asserts that the source of `core/pending` is on screen in the place of the list, and that the
/// Flow has no edits left.
fn shows_pending_source(rt: &Runtime<AppState>) {
    assert!(rt.find(DISCARD).is_none());
    assert!(rt.find("loop-source-back").is_some());
    assert_eq!(rt.state.loops_ui.source.identifier, PENDING);
    assert_eq!(rt.state.loops_ui.view_mode, LoopsViewMode::List);
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

/// Catches a link that closes the edited drawer or shows the list before the operator answers, that
/// asks a second time, or that opens nothing after **Discard**.
#[test]
fn a_history_link_to_an_unloaded_loop_leaves_the_edited_drawer_only_after_discard() {
    for edits_yaml in [false, true] {
        let follow = || {
            let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
            rt.state.show_tabs();
            press(&mut rt, BLOCKED);
            if edits_yaml {
                press(&mut rt, "drawer-mode-seg/segment1");
                press(&mut rt, "drawer-yaml-editor");
                rt.paste("# Mine\n");
                press(&mut rt, "drawer-mode-seg/segment0");
                assert!(rt.state.loops_ui.is_yaml_dirty());
            }
            follow_history_link(&mut rt);
            assert!(answer_read(&mut rt, &mut rx).is_empty());
            (rt, rx)
        };

        let (mut rt, mut rx) = follow();
        press(&mut rt, STAY);
        for _ in 0..2 {
            assert!(answer_read(&mut rt, &mut rx).is_empty());
            assert!(rt.find(STAY).is_none());
            assert!(rt.find("flow-loop-drawer").is_some());
            assert_eq!(rt.state.loops_ui.drawer_loop.as_deref(), Some(LOOP));
            assert!(rt.state.loops_ui.drafts.loops.contains_key(LOOP));
            assert!(rt.find(BLOCKED).is_none());
            assert_eq!(rt.state.loops_ui.is_yaml_dirty(), edits_yaml);
            press(&mut rt, FLOW);
        }

        let (mut rt, mut rx) = follow();
        press(&mut rt, DISCARD);
        assert_eq!(answer_read(&mut rt, &mut rx), [PENDING]);
        shows_pending_source(&rt);
    }
}

/// Changes the color of the label `ready` in the Flow, without a save.
fn recolor_ready(rt: &mut Runtime<AppState>) {
    press(rt, "flow-label-ready");
    press(rt, "label-swatch-b60205");
    press(rt, "label-form-apply");
    assert!(rt.state.loops_ui.has_unsaved_changes());
}

/// Follows a link to `core/pending`, and changes the color of a label before the project is read.
fn edit_before_the_read() -> (Runtime<AppState>, Sent) {
    let (mut rt, rx) = build_loops_runtime("loops");
    rt.state.show_tabs();
    rt.update(|s, _| run(s, "loop.open:core/pending"));
    rt.frame(0.1);
    recolor_ready(&mut rt);
    (rt, rx)
}

/// Catches a read that replaces the Flow with the list under the question about an edit made since
/// the link.
#[test]
fn a_late_read_leaves_the_edited_flow_only_after_discard() {
    let (mut rt, mut rx) = edit_before_the_read();
    assert!(answer_read(&mut rt, &mut rx).is_empty());
    press(&mut rt, STAY);
    assert!(rt.find(NODE).is_some());
    assert!(rt.state.loops_ui.has_unsaved_changes());
    press(&mut rt, FLOW);
    assert!(rt.find(STAY).is_none());

    let (mut rt, mut rx) = edit_before_the_read();
    answer_read(&mut rt, &mut rx);
    press(&mut rt, DISCARD);
    assert_eq!(answer_read(&mut rt, &mut rx), [PENDING]);
    shows_pending_source(&rt);
}

/// Catches a read that replaces the request that the open dialog is about, so that **Discard** opens
/// something else.
#[test]
fn a_late_read_keeps_the_question_that_is_open() {
    let (mut rt, mut rx) = edit_before_the_read();
    press(&mut rt, LIST);
    answer_read(&mut rt, &mut rx);
    press(&mut rt, DISCARD);
    assert!(rt.find("loops-list-view").is_some());
    assert!(answer_read(&mut rt, &mut rx).is_empty());
}

/// Catches a read that asks about the Flow while another page is on screen, and a link that is lost
/// because of it.
#[test]
fn a_late_read_asks_once_the_flow_is_on_screen_again() {
    let (mut rt, mut rx) = edit_before_the_read();
    press(&mut rt, "nav-overview");
    answer_read(&mut rt, &mut rx);
    assert_eq!(rt.state.route, Route::Overview);
    assert!(rt.find(DISCARD).is_none());

    press(&mut rt, "nav-loops-core");
    answer_read(&mut rt, &mut rx);
    assert!(rt.find(NODE).is_some());
    press(&mut rt, DISCARD);
    assert_eq!(answer_read(&mut rt, &mut rx), [PENDING]);
    shows_pending_source(&rt);
}

/// Catches a first click on a link that still waits for a read, and asks again after **Keep editing**
/// refused the second click.
#[test]
fn keep_editing_refuses_a_repeated_link_whenever_the_read_arrives() {
    for read_arrives in ["over the history", "under the question", "after the answer"] {
        let (mut rt, mut rx) = build_loops_runtime("loops");
        rt.state.show_tabs();
        follow_history_link(&mut rt);
        recolor_ready(&mut rt);
        if read_arrives == "over the history" {
            rt.update(|s, _| run(s, "nav.project-history:core"));
            assert!(answer_read(&mut rt, &mut rx).is_empty());
        }
        follow_history_link(&mut rt);
        assert!(rt.find(STAY).is_some(), "{read_arrives}");
        if read_arrives == "under the question" {
            assert!(answer_read(&mut rt, &mut rx).is_empty());
        }
        press(&mut rt, STAY);
        assert!(answer_read(&mut rt, &mut rx).is_empty());
        assert!(rt.find(STAY).is_none(), "{read_arrives}");
        assert!(rt.find(NODE).is_some(), "{read_arrives}");
        assert!(rt.state.loops_ui.has_unsaved_changes(), "{read_arrives}");
    }
}
