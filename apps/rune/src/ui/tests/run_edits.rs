//! The forms that edit the task of a run, while the edited task is on its way.

use rune::{Runtime, TextEdit};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{Can, RunCan};
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind, ServerPhase};

use super::{build_scene_runtime, open_page, run};
use crate::commands::ids;
use crate::state::{AppState, Route, RunEditFormState, RunState};
use crate::ui::scenes::{detail::sample_run_detail, sample_run_summary};
use crate::ui::tests_design::is_disabled;

const TASK: &str = "Updated task";

type App = (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>);

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.settle_all();
    rt.click(key);
    rt.settle_all();
}

fn show(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    show(rt);
}

/// The task page with the form that edits run-142 in the history.
fn history() -> App {
    let (mut rt, rx) = build_scene_runtime("task");
    let task = rt.state.active_task.as_mut().unwrap();
    let runs = &mut task.task.as_mut().unwrap().runs;
    runs[0] = sample_run_summary("run-142", "core/implement", "Failed");
    // Tall enough for the whole form.
    rt.set_viewport((1360.0, 1400.0), 1.0);
    show(&mut rt);
    click(&mut rt, "task-step-menu-btn-run-142");
    click(&mut rt, "step-menu-edit-retry-run-142");
    (rt, rx)
}

/// The board with the form that edits run-139 in the run drawer.
fn drawer() -> App {
    let (mut rt, rx) = build_scene_runtime("board");
    rt.set_viewport((1360.0, 1400.0), 1.0);
    rt.state.agents = vec!["coding-agent".to_owned()];
    let mut detail = sample_run_detail();
    detail.run.id = "run-139".to_owned();
    detail.run.state = "Succeeded".into();
    detail.run.can = RunCan {
        run_again: Can::allowed(),
        ..RunCan::default()
    };
    run(&mut rt.state, ids::RUN_OPEN.on("run-139"));
    rt.state.active_run = Some(RunState::from_detail(detail));
    show(&mut rt);
    click(&mut rt, "run-drawer-actions-more");
    click(&mut rt, "run-drawer-more-edit-run-again");
    (rt, rx)
}

fn history_form(state: &mut AppState) -> Option<&mut RunEditFormState> {
    let editing = state.active_task.as_mut()?.step_editing.as_mut();
    editing.map(|(_, form)| form)
}

fn drawer_form(state: &mut AppState) -> Option<&mut RunEditFormState> {
    state.run_drawer.as_mut()?.editing.as_mut()
}

/// Counts the edited tasks among the requests.
fn sent_edits(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> usize {
    let sent = std::iter::from_fn(|| rx.try_recv().ok());
    sent.filter(|cmd| {
        matches!(cmd, AppCommand::RunAction {
            action: RunActionKind::EditAndRetry { task, .. } | RunActionKind::RunAgain { task, .. },
            ..
        } if task == TASK)
    })
    .count()
}

fn restart(rt: &mut Runtime<AppState>) {
    for phase in [ServerPhase::Starting, ServerPhase::Ready] {
        let mut server = rt.state.server.clone();
        server.phase = phase;
        apply(rt, BackendEvent::ServerStatusChanged(server));
    }
}

fn finish(rt: &mut Runtime<AppState>, error: Option<&str>) {
    let event = BackendEvent::RunActionFinished {
        run_id: "run-142".to_owned(),
        label: "Retry run".to_owned(),
        error: error.map(str::to_owned),
    };
    apply(rt, event);
}

/// Catches a form that stays on **Saving…** after the server restarts, in the history and in the
/// drawer.
#[test]
fn a_restart_lets_an_edited_task_be_sent_again() {
    type Open = fn() -> App;
    type Form = fn(&mut AppState) -> Option<&mut RunEditFormState>;
    let screens: [(Open, Form, _); 2] = [
        (
            history,
            history_form,
            [
                "task-step-edit-submit-run-142",
                "task-step-edit-cancel-run-142",
            ],
        ),
        (
            drawer,
            drawer_form,
            ["run-drawer-edit-submit", "run-drawer-edit-close"],
        ),
    ];
    for (open, form, keys) in screens {
        let (mut rt, mut rx) = open();
        form(&mut rt.state).unwrap().task_edit = TextEdit::new(TASK);
        show(&mut rt);
        click(&mut rt, keys[0]);
        assert_eq!(sent_edits(&mut rx), 1, "{}", keys[0]);
        for key in keys {
            assert!(is_disabled(&rt, key), "{key} while the task is sent");
        }

        restart(&mut rt);
        for key in keys {
            assert!(!is_disabled(&rt, key), "{key} after the restart");
        }
        click(&mut rt, keys[0]);
        assert_eq!(sent_edits(&mut rx), 1, "{} after the restart", keys[0]);
    }
}

/// Catches a form that misses the result, or the restart, that arrives while another page is open:
/// it stays on **Saving…**, loses the draft, or stays open after the task was saved.
#[test]
fn an_edited_task_settles_while_another_page_is_open() {
    let submit = "task-step-edit-submit-run-142";
    type Settle = fn(&mut Runtime<AppState>);
    let ends: [(_, Settle); 3] = [
        ("refused", |rt| finish(rt, Some("Refused"))),
        ("restarted", restart),
        ("saved", |rt| finish(rt, None)),
    ];
    for (end, settle) in ends {
        let (mut rt, mut rx) = history();
        let task = rt.state.route.clone();
        history_form(&mut rt.state).unwrap().task_edit = TextEdit::new(TASK);
        show(&mut rt);
        click(&mut rt, submit);
        assert_eq!(sent_edits(&mut rx), 1, "{end}");

        open_page(&mut rt.state, Route::Overview);
        show(&mut rt);
        settle(&mut rt);
        open_page(&mut rt.state, task);
        show(&mut rt);

        if end == "saved" {
            assert!(history_form(&mut rt.state).is_none());
            continue;
        }
        let form = history_form(&mut rt.state).unwrap();
        assert_eq!(form.task_edit.text, TASK, "{end}");
        let error = (end == "refused").then_some("Refused");
        assert_eq!(form.error.as_deref(), error, "{end}");
        assert!(!is_disabled(&rt, submit), "{end}");
        click(&mut rt, submit);
        assert_eq!(sent_edits(&mut rx), 1, "{end}, then sent again");
    }
}
