//! What opens a page, and what the page before leaves for the next one.

use usine_rune_core::api::types::{Can, RunAgainResult};

use super::off::open_off;
use super::*;
use crate::ui::components::in_app_link;

const TOAST: &str = "Opened a new run";
const SERVER: &str = "http://127.0.0.1:4680";

fn claimed(run_id: &str) -> BackendEvent {
    BackendEvent::RunAgainFinished {
        item_key: None,
        run_id: run_id.to_owned(),
        project: Some("core".to_owned()),
        result: Ok(RunAgainResult::Claimed {
            run_id: "run-new".to_owned(),
            event_id: "event-new".to_owned(),
        }),
        open_on_claim: true,
    }
}

fn can_run_again(state: &mut AppState) {
    let run = state.active_run.as_mut().expect("a run");
    let run = &mut run.detail.as_mut().expect("a loaded run").run;
    run.state = "Succeeded".into();
    run.can.run_again = Can::allowed();
}

fn shown_run(rt: &Runtime<AppState>) -> Option<&str> {
    match &rt.state.route {
        Route::RunDetail { run_id, .. } => Some(run_id),
        _ => None,
    }
}

/// Presses `point` twice, `after` seconds apart. A hand moves a little in between.
fn press_twice(rt: &mut Runtime<AppState>, (x, y): (f32, f32), after: f64) {
    press_at(rt, (x, y));
    rt.frame(after);
    press_at(rt, (x + 1.0, y));
}

fn press_at(rt: &mut Runtime<AppState>, (x, y): (f32, f32)) {
    rt.pointer_move(x, y);
    rt.button_down(x, y, PointerButton::Primary);
    rt.button_up(x, y, PointerButton::Primary);
    settle(rt);
}

/// Catches a new run that takes the place of another run, opened before the server answered.
#[test]
fn a_late_new_run_leaves_the_run_on_screen() {
    let (mut rt, mut rx) = open("run", 860.0, can_run_again);
    click(&mut rt, "run-page-action-run-again");
    let asked = |cmd: &AppCommand| {
        matches!(cmd, AppCommand::RunAgainUnchanged { run_id, .. } if run_id == "run-142")
            || matches!(cmd, AppCommand::RunAction { run_id, .. } if run_id == "run-142")
    };
    assert!(sent(&mut rx).iter().any(asked));
    run(&mut rt, "run.open:core/run-31");
    apply(&mut rt, claimed("run-142"));

    assert_eq!(shown_run(&rt), Some("run-31"));
    assert_eq!(rt.state.workspace.len(), 1);
    assert!(on_screen(&rt, TOAST));
}

/// Catches a new run that stays closed though the page of the first one is still on screen.
#[test]
fn a_new_run_replaces_the_run_it_repeats() {
    let (mut rt, _rx) = open("run", 860.0, can_run_again);
    click(&mut rt, "run-page-action-run-again");
    apply(&mut rt, claimed("run-142"));

    assert_eq!(shown_run(&rt), Some("run-new"));
    assert_eq!(rt.state.workspace.len(), 1);
}

fn title_of_running_task(rt: &Runtime<AppState>) -> (f32, f32) {
    let running = rt.elements().into_iter();
    let title = running
        .filter(|e| e.path.contains("/running-run-142/"))
        .find(|e| e.role == "button")
        .expect("the title of the task");
    let [x, y, w, h] = title.rect;
    (x + w / 2.0, y + h / 2.0)
}

/// Catches a second press that acts on the page that the first one opened, and a press that does
/// nothing long after.
#[test]
fn a_double_click_on_a_task_title_opens_the_task_alone() {
    for (after, opens_run) in [(0.1, false), (1.0, true)] {
        let (mut rt, _rx) = open_off("overview", 860.0, |state| {
            // The data of the page that the first press opens.
            scene("task", state);
            state.route = Route::Overview;
        });
        let title = title_of_running_task(&rt);
        press_at(&mut rt, title);
        let under = rt
            .find("task-step-loop-run-142")
            .expect("the loop of the run");
        click(&mut rt, "nav-overview");
        rt.frame(1.0);
        // The loop of the run on the task page ends up under the title.
        wheel_over(&mut rt, "overview-scroll", title.1 - under.1);
        let title = title_of_running_task(&rt);
        assert!((title.1 - under.1).abs() < 8.0, "{title:?} over {under:?}");
        press_twice(&mut rt, (under.0, title.1), after);

        assert!(matches!(rt.state.route, Route::TaskDetail { .. }));
        assert_eq!(rt.state.run_drawer.is_some(), opens_run, "after {after} s");
    }
}

/// Catches a group of the sidebar that folds on the second press of a double click, or when the
/// operator selects its page again.
#[test]
fn only_the_arrow_of_a_sidebar_group_folds_it() {
    for (row, entity) in [
        ("nav-agents", "nav-agent-coding-agent"),
        ("nav-workers", "nav-worker-local-worker"),
    ] {
        let (mut rt, _rx) = open("sidebar", 1600.0, |_| {});
        let point = rt.find(row).expect("the row");
        press_twice(&mut rt, point, 0.1);
        assert!(rt.find(entity).is_some(), "{row}");
        rt.frame(1.0);
        click(&mut rt, row);
        assert!(rt.find(entity).is_some(), "{row}");

        click(&mut rt, &row.replace("nav-", "nav-fold-"));
        assert!(rt.find(entity).is_none(), "{row}");
    }
}

/// Catches a copied link of a conversation that opens Overview.
#[test]
fn the_copied_link_of_a_conversation_opens_it() {
    let (mut rt, _rx) = open("conversations", 860.0, |state| {
        state.server.url = Some(SERVER.to_owned());
    });
    let link = rt.state.conversation_link("conv-2").expect("a link");
    let path = link.strip_prefix(SERVER).expect("a link of the server");
    for link in [link.as_str(), path] {
        let call = in_app_link(&rt.state, link).map(|call| call.to_string());
        assert_eq!(call.as_deref(), Some("conversation.open:conv-2"), "{link}");
    }

    run(&mut rt, "conversation.open:conv-2");
    assert_eq!(rt.state.page_conversation(), Some("conv-2"));
}

/// Catches a list that opens at its top after a page that one of its rows opened.
#[test]
fn a_list_comes_back_at_its_position_in_the_same_session() {
    // A scene, its area, a row, the row to open, and the row of the sidebar.
    let cases = [(
        "board",
        "lane-scroll-ready",
        "board-card-acme/core#151",
        "nav-board-core",
    )];
    for tabs in [true, false] {
        for (scene, area, item, page) in cases {
            let (mut rt, _rx) = open_off(scene, 420.0, |state| {
                if tabs {
                    state.show_tabs();
                }
            });
            let list = rt.state.route.clone();
            let start = top(&rt, item);
            wheel_over(&mut rt, area, 40.0);
            let left = top(&rt, item);
            assert!(left < start - 20.0, "{scene} scrolls: {start} to {left}");

            click(&mut rt, item);
            assert_ne!(rt.state.route, list, "{scene}");
            click(&mut rt, page);

            assert_eq!(rt.state.route, list, "{scene}");
            assert!((top(&rt, item) - left).abs() < 1.0, "{scene}, {tabs}");
        }
    }
}
