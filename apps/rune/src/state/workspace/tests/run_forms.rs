//! What an action on a run leaves of the prompts that the operator typed for it elsewhere.

use usine_rune_core::api::types::{Can, RunAgainResult, RunStateView};
use usine_rune_core::commands::RunActionKind;

use super::*;
use crate::ui::scenes::detail::sample_run_detail;
use crate::ui::scenes::sample_run_summary;

const RUN: &str = "run-142";

/// The page of a run that ended as `status`, in a tab after the page of its task. The form that
/// `edit` opens on it has the prompt "Mine".
fn typed_on_the_run_page(status: &str, edit: &str) -> Window {
    let (mut rt, mut rx) = open("task", 1600.0, |state| {
        let page = state.active_task.as_mut().expect("a task");
        let task = page.task.as_mut().expect("a loaded task");
        task.runs = vec![sample_run_summary(RUN, "core/implement", status)];
    });
    run(&mut rt, "tab.open:run.open:core/run-142");
    let mut detail = sample_run_detail();
    detail.run.state = RunStateView::from(status);
    detail.run.can = sample_run_summary(RUN, "core/implement", status).can;
    detail.run.can.cancel = Can::denied();
    let loaded = BackendEvent::RunLoaded {
        detail,
        append_tail: false,
        prepend_earlier: false,
        earlier_attempt_id: None,
    };
    apply(&mut rt, loaded);
    type_in_form(&mut rt, "run-page", edit, "Mine");
    sent(&mut rx);
    (rt, rx)
}

/// Opens the form of a run page or of the drawer, and replaces its prompt.
pub(super) fn type_in_form(rt: &mut Runtime<AppState>, part: &str, edit: &str, prompt: &str) {
    let button = format!("{part}-action-{edit}");
    if rt.find(&button).is_some() {
        click(rt, &button);
    } else {
        click(rt, &format!("{part}-actions-more"));
        click(rt, &format!("{part}-more-{edit}"));
    }
    click(rt, &format!("{part}-edit-task"));
    press(rt, shortcut('a'));
    rt.paste(prompt);
    settle(rt);
}

fn page_prompt(rt: &Runtime<AppState>) -> Option<(String, bool)> {
    let page = rt.state.active_run.as_ref().expect("a run");
    let form = page.editing.as_ref()?;
    Some((form.task_edit.text.clone(), form.submitting))
}

fn mine() -> Option<(String, bool)> {
    Some(("Mine".to_owned(), false))
}

fn action(rx: &mut UnboundedReceiver<AppCommand>) -> RunActionKind {
    let mut commands = sent(rx).into_iter();
    let action = commands.find_map(|command| match command {
        AppCommand::RunAction { run_id, action } if run_id == RUN => Some(action),
        _ => None,
    });
    action.expect("an action on the run")
}

fn retried(error: Option<&str>) -> BackendEvent {
    BackendEvent::RunActionFinished {
        run_id: RUN.to_owned(),
        label: "Retry".to_owned(),
        error: error.map(str::to_owned),
    }
}

fn claimed() -> BackendEvent {
    BackendEvent::RunAgainFinished {
        item_key: None,
        run_id: RUN.to_owned(),
        project: Some("core".to_owned()),
        result: Ok(RunAgainResult::Claimed {
            run_id: "run-new".to_owned(),
            event_id: "event-new".to_owned(),
        }),
        open_on_claim: true,
    }
}

fn step_menu(rt: &mut Runtime<AppState>, item: &str) {
    click(rt, "task-tab-result");
    click(rt, "task-step-menu-btn-run-142");
    click(rt, item);
}

/// Catches a **Retry** on the page of a task that clears the prompt typed on the page of the run,
/// or gives it the error.
#[test]
fn a_retry_on_a_task_page_leaves_the_prompt_on_the_run_page() {
    for error in [None, Some("The worker is gone")] {
        let (mut rt, mut rx) = typed_on_the_run_page("Failed", "edit-retry");
        press(&mut rt, shortcut('1'));
        step_menu(&mut rt, "retry");
        assert!(matches!(action(&mut rx), RunActionKind::Retry));
        apply(&mut rt, retried(error));

        press(&mut rt, shortcut('2'));
        assert_eq!(page_prompt(&rt), mine());
        let run = rt.state.active_run.as_ref().expect("a run");
        assert_eq!(run.editing.as_ref().and_then(|f| f.error.clone()), None);
        assert!(rt.find("run-page-edit-form").is_some());
    }
}

/// Catches a form of the drawer that closes the one of the run page with it, and one that stays
/// after its own answer.
#[test]
fn the_form_of_the_drawer_ends_alone() {
    let (mut rt, mut rx) = typed_on_the_run_page("Failed", "edit-retry");
    press(&mut rt, shortcut('1'));
    step_menu(&mut rt, "open-in-drawer");
    type_in_form(&mut rt, "run-drawer", "edit-retry", "The drawer's");
    let prompt = |rt: &Runtime<AppState>| {
        let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
        let form = drawer.editing.as_ref();
        form.map(|form| (form.task_edit.text.clone(), form.error.clone()))
    };
    let mut answer = |rt: &mut Runtime<AppState>, error| {
        click(rt, "run-drawer-edit-submit");
        assert!(matches!(
            action(&mut rx),
            RunActionKind::EditAndRetry { task, .. } if task == "The drawer's"
        ));
        apply(rt, retried(error));
    };
    let busy = "The server is busy";
    answer(&mut rt, Some(busy));
    assert_eq!(
        prompt(&rt),
        Some(("The drawer's".to_owned(), Some(busy.to_owned())))
    );
    answer(&mut rt, None);
    assert_eq!(prompt(&rt), None);

    press(&mut rt, shortcut('2'));
    assert_eq!(page_prompt(&rt), mine());
}

/// Catches a **Run again** that puts the new run in the place of a run page with a prompt that it
/// didn't send.
#[test]
fn run_again_leaves_the_prompt_on_the_run_page() {
    let (mut rt, mut rx) = typed_on_the_run_page("Succeeded", "edit-run-again");
    press(&mut rt, shortcut('1'));
    step_menu(&mut rt, "run-again");
    let commands = sent(&mut rx);
    let sends = |command: &AppCommand| matches!(command, AppCommand::RunAgainUnchanged { run_id, .. } if run_id == RUN);
    assert!(commands.iter().any(sends), "{commands:?}");
    apply(&mut rt, claimed());
    let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
    assert_eq!(drawer.run_id, "run-new");
    press(&mut rt, shortcut('2'));
    assert_eq!(page_prompt(&rt), mine());

    // From the page itself, the new run opens beside the one with the prompt.
    click(&mut rt, "run-page-actions-more");
    click(&mut rt, "run-page-more-run-again");
    assert!(matches!(action(&mut rx), RunActionKind::RunAgain { .. }));
    apply(&mut rt, claimed());
    let shown = |rt: &Runtime<AppState>| match &rt.state.route {
        Route::RunDetail { run_id, .. } => run_id.clone(),
        route => panic!("a run, not {route:?}"),
    };
    assert_eq!(
        (shown(&rt).as_str(), rt.state.workspace.len()),
        ("run-new", 3)
    );
    press(&mut rt, shortcut('2'));
    assert_eq!((shown(&rt).as_str(), page_prompt(&rt)), (RUN, mine()));

    // The form that sends the action goes, and the new run takes the place of its page.
    run(&mut rt, "tab.select:3");
    run(&mut rt, "tab.close");
    press(&mut rt, shortcut('2'));
    sent(&mut rx);
    click(&mut rt, "run-page-edit-submit");
    let sent = action(&mut rx);
    assert!(matches!(sent, RunActionKind::RunAgain { task, .. } if task == "Mine"));
    apply(&mut rt, claimed());
    assert_eq!(
        (shown(&rt).as_str(), rt.state.workspace.len()),
        ("run-new", 2)
    );
}

/// Catches an edited **Run again** that the server refuses without saying why in the form, or that
/// loses the prompt.
#[test]
fn a_refused_run_again_shows_the_reason_in_its_form() {
    let refusal = "Agent reviewer can't run loop core/implement, because they have no worker in common. The agent is limited to worker-b, and the loop to worker-a.";
    let (mut rt, mut rx) = typed_on_the_run_page("Succeeded", "edit-run-again");
    click(&mut rt, "run-page-edit-submit");
    assert!(matches!(action(&mut rx), RunActionKind::RunAgain { task, .. } if task == "Mine"));
    let refused = BackendEvent::RunAgainFinished {
        item_key: None,
        run_id: RUN.to_owned(),
        project: Some("core".to_owned()),
        result: Err(refusal.to_owned()),
        open_on_claim: true,
    };
    apply(&mut rt, refused);
    assert_eq!(page_prompt(&rt), mine());
    // The actions of the page show the same reason, outside the form.
    let elements = rt.elements().into_iter().filter(|el| !el.exiting);
    let mut in_form = elements.filter(|el| el.path.contains("/run-page-edit-form/"));
    assert!(
        in_form.any(|el| el.text.as_deref() == Some(refusal)),
        "the reason in the form"
    );
}
