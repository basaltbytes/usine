//! `loop.open` on the **Loops** page, which can hold edits of its own.

use super::*;
use crate::commands::ids;
use crate::ui::loops::LoopsViewMode;
use crate::ui::tests::run;

const REVIEW: &str = "loop.open:core/review";
const IMPLEMENT: &str = "loop.open:core/implement";

fn drawer(rt: &Runtime<AppState>) -> Option<&str> {
    rt.find("flow-loop-drawer")?;
    rt.state.loops_ui.drawer_loop.as_deref()
}

fn call(rt: &mut Runtime<AppState>, call: &str) {
    run(&mut rt.state, call);
    rt.invalidate();
    frame(rt);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    frame(rt);
}

/// Catches the text of a loop that the drawer of another one replaces without a question.
#[test]
fn unsaved_yaml_holds_back_the_drawer_of_another_loop() {
    let (mut rt, mut sent) = open("loops-drawer", Value::Null);
    click(&mut rt, "drawer-mode-seg/segment1");
    click(&mut rt, "drawer-yaml-editor");
    rt.paste("# Mine");
    frame(&mut rt);
    let text = rt.state.loops_ui.yaml.edit.text.clone();
    assert!(text.contains("# Mine"));

    // The loop that is open already keeps its text without a question.
    call(&mut rt, IMPLEMENT);
    assert!(rt.find("leave-guard-discard-btn").is_none());
    assert_eq!(rt.state.loops_ui.yaml.edit.text, text);

    call(&mut rt, REVIEW);
    click(&mut rt, "leave-guard-stay-btn");
    assert_eq!(drawer(&rt), Some("core/implement"));
    assert_eq!(rt.state.loops_ui.yaml.edit.text, text);
    assert!(rt.state.loops_ui.is_yaml_dirty());

    call(&mut rt, REVIEW);
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(drawer(&rt), Some("core/review"));
    assert!(!rt.state.loops_ui.has_unsaved_changes());
    let mut sent = sent_commands(&mut sent).into_iter();
    assert!(!sent.any(|cmd| matches!(cmd, AppCommand::SaveLoopText { .. })));
}

/// Catches the edits in a loop's form that the loops of another project replace without a question.
#[test]
fn an_unsaved_form_holds_back_a_loop_of_another_project() {
    let (mut rt, _sent) = open("loops-drawer", Value::Null);
    click(&mut rt, "drawer-trig-without-rm-blocked");
    assert!(rt.state.loops_ui.drafts.is_dirty());
    assert!(!rt.state.loops_ui.is_yaml_dirty());
    let core = rt.state.route.clone();

    call(&mut rt, "loop.open:billing/review");
    click(&mut rt, "leave-guard-stay-btn");
    assert_eq!(rt.state.route, core);
    assert!(rt.state.loops_ui.drafts.is_dirty());

    call(&mut rt, "loop.open:billing/review");
    click(&mut rt, "leave-guard-discard-btn");
    let billing = Route::Loops {
        project: "billing".to_owned(),
    };
    assert_eq!(rt.state.route, billing);
    let drawer = rt.state.loops_ui.drawer_loop.as_deref();
    assert_eq!(drawer, Some("billing/review"));
}

/// Catches the editor of a loop's source that closes with its edits, and a request that is lost
/// after **Discard**, or that stays in the list, which has no drawer.
#[test]
fn an_unsaved_source_holds_back_a_loop_of_the_same_project() {
    for view in [LoopsViewMode::Flow, LoopsViewMode::List] {
        let (mut rt, _sent) = open("loops-source", Value::Null);
        rt.state.loops_ui.view_mode = view;
        rt.invalidate();
        frame(&mut rt);
        click(&mut rt, "entity-source-textarea-loop-core_implement");
        rt.paste("# Mine");
        frame(&mut rt);
        let text = rt.state.loops_ui.source.source_input.text.clone();
        assert!(text.contains("# Mine"));

        call(&mut rt, REVIEW);
        click(&mut rt, "leave-guard-stay-btn");
        assert_eq!(rt.state.loops_ui.source.source_input.text, text);
        assert!(rt.state.loops_ui.source.has_unsaved_changes());

        call(&mut rt, REVIEW);
        click(&mut rt, "leave-guard-discard-btn");
        assert_eq!(drawer(&rt), Some("core/review"));
    }
}

/// Catches a drawer that stays out of sight, because the page last showed the list.
#[test]
fn a_loop_opens_in_flow_after_the_list() {
    // The first loop is new to the page. The drawer of the second was open before the list.
    for (loop_call, name) in [(REVIEW, "core/review"), (IMPLEMENT, "core/implement")] {
        let (mut rt, _sent) = open("loops-drawer", Value::Null);
        click(&mut rt, "loops-view-switch/segment1");
        assert!(rt.find("loops-list-view").is_some());
        call(&mut rt, "nav.overview");
        call(&mut rt, loop_call);
        assert_eq!(drawer(&rt), Some(name));
    }
}

/// Catches a second save of the same drafts while the server still writes the first one.
#[test]
fn a_flow_saves_once_until_the_server_answers() {
    let (mut rt, mut sent) = open("loops-drawer", Value::Null);
    click(&mut rt, "drawer-trig-without-rm-blocked");
    sent_commands(&mut sent);
    call(&mut rt, "flow.save");
    rt.update(|s, tx| assert!(!s.run_command(ids::FLOW_SAVE, tx)));
    let saves = sent_commands(&mut sent).into_iter();
    let saves = saves.filter(|cmd| matches!(cmd, AppCommand::SaveFlowBatch { .. }));
    assert_eq!(saves.count(), 1);

    let refused = BackendEvent::FlowSaveFinished {
        request_id: rt.state.loops_ui.saving.expect("a running save"),
        project: "core".to_owned(),
        results: Vec::new(),
        summary: "Nothing was saved".to_owned(),
    };
    rt.update(|s, tx| s.apply_backend_event(refused, tx));
    frame(&mut rt);
    call(&mut rt, "flow.save");
}
