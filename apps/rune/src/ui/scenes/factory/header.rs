use serde_json::{Value, json};
use usine_rune_core::api::types::{
    ApprovalBasis, ApprovalDecision, ApprovalLabel, AttemptOutcomeView, AttemptView, Can, CostView,
    FailureView, Message, OutOfMemoryKillsView, RunDetailView, RunDurationView, RunPoolUsageView,
    RunUsageView, RunningAttemptView,
};

use super::{
    PROJECT, REPOSITORY, add_task, ago, blossom, brain, issue, pull_request, rows, runs, set_needs,
    spark,
};
use crate::state::{
    AppState, CancelQuestion, CardKind, OutlineSelection, Route, RunDrawerState, RunDrawerTab,
    RunState,
};
use crate::ui::scenes::detail::sample_run_detail;

const TITLE: &str = "macOS: Restart to update installs the new desktop app and doesn't start it";
const LONG: &str = " when the update was downloaded while a run was still attached to the local server and the window was closed from the menu bar";
const RUN: &str = "03c77952-6c1e-4d0e-9f0e-7d6d3c1f0a11";

/// A moment in the life of a run that its header shows in its own way.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::ui::scenes) enum Moment {
    Running,
    SecondAttempt,
    Approval,
    AwaitingCi,
    Reconnecting,
    Failed,
    Succeeded,
    Canceled,
    Scheduled,
    Review,
}

fn attempt(number: u64, minutes: i64) -> AttemptView {
    AttemptView {
        id: format!("att-2041-{number}"),
        number,
        worker: "boat-pool".to_owned(),
        worker_access: None,
        brain: spark(),
        task: String::new(),
        agent: "developer".to_owned(),
        operator_intervened: false,
        started_at: ago(minutes),
        outcome: None,
        ended_at: None,
        salvage: None,
        start: None,
        reattached_at: None,
        reattached_line: None,
        out_of_memory: None,
    }
}

fn end(attempt: &mut AttemptView, minutes: i64, outcome: AttemptOutcomeView) {
    attempt.ended_at = Some(ago(minutes));
    attempt.outcome = Some(outcome);
}

fn failed(message: &str) -> AttemptOutcomeView {
    AttemptOutcomeView::Failed {
        failure: FailureView::InfraFailure {
            message: message.to_owned(),
        },
        report: None,
        outcome: None,
    }
}

fn detail(moment: Moment) -> RunDetailView {
    let mut detail = sample_run_detail();
    detail.transcript.clear();
    detail.session_state.clear();
    detail.earlier_transcript.clear();
    detail.worker = Some("boat-pool".to_owned());
    detail.usage = RunUsageView {
        tokens: 265_900,
        pools: vec![RunPoolUsageView {
            pool: "default".to_owned(),
            label: "Default".to_owned(),
            tokens: 265_900,
            cost: Some(CostView {
                usd: 4.12,
                estimate: false,
            }),
        }],
        sessions: Vec::new(),
    };
    let run = &mut detail.run;
    run.id = RUN.to_owned();
    run.item_key = format!("{REPOSITORY}#2041");
    run.repository = REPOSITORY.to_owned();
    run.loop_name = format!("{PROJECT}/start-dev");
    run.agent = "developer".to_owned();
    run.agent_brain = spark();
    run.task = "Select **Restart to update** in the desktop app on macOS.".to_owned();
    run.opened_at = ago(22);
    run.pull_request_url = None;
    run.attempts = vec![attempt(1, 22)];
    run.can = Default::default();
    run.can.cancel = Can::allowed();

    let pull_request_url = |number: u64| format!("https://github.com/{REPOSITORY}/pull/{number}");
    match moment {
        Moment::Running => {}
        Moment::SecondAttempt => {
            end(&mut run.attempts[0], 15, failed("The machine stopped"));
            run.attempts.push(attempt(2, 14));
        }
        Moment::Approval => {
            run.state = "Waiting".into();
            run.attempts.clear();
            run.can.approve = Can::allowed();
            run.approval_decision = Some(decision());
            detail.worker = None;
            detail.usage = Default::default();
        }
        Moment::AwaitingCi => {
            run.state = "AwaitingCi".into();
            end(&mut run.attempts[0], 0, AttemptOutcomeView::AwaitingCi);
            run.pull_request_url = Some(pull_request_url(2048));
        }
        Moment::Reconnecting => {
            run.reconnecting = Some(Message {
                code: "run.reconnecting".into(),
                message: "Reconnecting to the attempt on boat-pool after a server restart. Last error: The machine can't be reached".into(),
                ..Default::default()
            });
        }
        Moment::Failed => {
            run.state = "Failed".into();
            end(&mut run.attempts[0], 0, failed("The machine stopped"));
            run.attempts[0].out_of_memory = Some(OutOfMemoryKillsView {
                kills: 1,
                memory_mib: 8192,
                processes: Vec::new(),
            });
            run.can.cancel = Can::denied();
            run.can.retry = Can::allowed();
            run.can.edit_and_retry = Can::allowed();
            run.can.resolve_failure = Can::allowed();
        }
        Moment::Succeeded => {
            run.state = "Succeeded".into();
            end(
                &mut run.attempts[0],
                0,
                AttemptOutcomeView::Succeeded { outcome: None },
            );
            run.pull_request_url = Some(pull_request_url(2048));
            run.can.cancel = Can::denied();
            run.can.run_again = Can::allowed();
        }
        Moment::Canceled => {
            run.state = "Canceled".into();
            end(&mut run.attempts[0], 0, AttemptOutcomeView::Canceled);
            run.can.cancel = Can::denied();
            run.can.run_again = Can::allowed();
        }
        Moment::Scheduled => {
            run.loop_name = format!("{PROJECT}/nightly-audit");
            run.item_key = "schedule:nightly-audit".to_owned();
            run.attempts = vec![attempt(1, 6)];
            run.attempts[0].brain = brain(super::SPARK, "claude-sonnet-5-6", "medium");
            let zone = iana_time_zone::get_timezone().unwrap_or_default();
            detail.event_payload = json!({ "tick": { "cron": "50 15 * * *", "tz": zone } });
        }
        Moment::Review => {
            run.loop_name = format!("{PROJECT}/review-pr");
            run.item_key = format!("{REPOSITORY}#2035");
            run.agent = "reviewer".to_owned();
            run.attempts = vec![attempt(1, 4)];
            run.attempts[0].brain = blossom();
        }
    }
    let millis = |minutes: u64| minutes * 60_000;
    let run = &detail.run;
    let latest = run.attempts.last();
    detail.duration = match latest {
        Some(latest) if latest.ended_at.is_none() => RunDurationView {
            ended_millis: if run.attempts.len() > 1 { millis(7) } else { 0 },
            running_since: Some(latest.started_at.clone()),
            unmeasured: 0,
        },
        Some(_) => RunDurationView {
            ended_millis: millis(22),
            ..Default::default()
        },
        None => Default::default(),
    };
    detail
}

pub(super) fn decision() -> ApprovalDecision {
    ApprovalDecision {
        required: true,
        basis: ApprovalBasis::Condition,
        condition: Some("labelEvents[\"ready-for-agent\"].actorType != \"User\"".to_owned()),
        error: None,
        ask_label: Some("ready-for-agent".to_owned()),
        labels: vec![ApprovalLabel {
            label: "ready-for-agent".to_owned(),
            actor: Some("usine-supervisor".to_owned()),
            actor_type: Some("Bot".to_owned()),
        }],
    }
}

fn items(moment: Moment, title: &str) -> Vec<Vec<Value>> {
    let started = issue(REPOSITORY, 2041, title);
    let pull = |state: &str| pull_request(2048, "Start the app after an update", state);
    let reviewed = vec![
        issue(REPOSITORY, 2016, rows::RUN_AGAIN),
        pull_request(2035, "Keep the run in progress", "pr-open"),
    ];
    let own = match moment {
        Moment::AwaitingCi => vec![started, pull("pr-open")],
        Moment::Succeeded => vec![started, pull("pr-merged")],
        _ => vec![started],
    };
    vec![own, reviewed]
}

fn show(state: &mut AppState, moment: Moment, title: &str) {
    runs(state);
    for task in items(moment, title) {
        add_task(state, task);
    }
    let detail = detail(moment);
    // The sidebar shows the run as its page does.
    let waits = match moment {
        Moment::Approval => Some(rows::approval_of(2041, title)),
        Moment::Failed => Some(rows::failure_of(2041, title)),
        _ => None,
    };
    if let Some(mut need) = waits {
        need.raw["runId"] = json!(detail.run.id);
        set_needs(state, vec![need]);
    }
    if moment == Moment::Scheduled {
        state.desk.running.insert(0, rows::nightly());
    }
    let own_row = |entry: &RunningAttemptView| match moment {
        Moment::Scheduled => entry.run.loop_name == detail.run.loop_name,
        Moment::Review => entry.run.id == "run-2016",
        _ => entry.run.id == "run-2041",
    };
    if detail.run.state == "Running" {
        for entry in state.desk.running.iter_mut().filter(|entry| own_row(entry)) {
            entry.run.id.clone_from(&detail.run.id);
            if let Some(latest) = detail.run.attempts.last() {
                entry.attempt.started_at.clone_from(&latest.started_at);
            }
        }
    } else {
        state.desk.running.retain(|entry| !own_row(entry));
    }
    state.route = Route::RunDetail {
        project: Some(PROJECT.to_owned()),
        run_id: detail.run.id.clone(),
    };
    let mut run = RunState::from_detail(detail);
    run.selection = Some(OutlineSelection::Task);
    state.active_run = Some(run);
}

/// The run on its page.
pub(in crate::ui::scenes) fn page(state: &mut AppState, moment: Moment) {
    show(state, moment, TITLE);
}

/// A title that doesn't fit on two lines.
pub(in crate::ui::scenes) fn long(state: &mut AppState, moment: Moment) {
    show(state, moment, &format!("{TITLE}{LONG}"));
}

/// Puts the run of the page into the drawer, over the board.
pub(in crate::ui::scenes) fn drawer(state: &mut AppState, show: impl FnOnce(&mut AppState)) {
    show(state);
    state.route = Route::Board {
        project: PROJECT.to_owned(),
    };
    let mut drawer = RunDrawerState::new(RUN.to_owned(), Some(PROJECT.to_owned()));
    drawer.tab = RunDrawerTab::Prompt;
    if let Some(run) = &mut state.active_run {
        drawer.actions_more_open = std::mem::take(&mut run.actions_more_open);
        drawer.confirm_cancel = run.confirm_cancel.take();
    }
    state.run_drawer = Some(drawer);
}

pub(in crate::ui::scenes) fn menu(state: &mut AppState) {
    page(state, Moment::Running);
    if let Some(run) = &mut state.active_run {
        run.actions_more_open = true;
    }
}

/// The menu after the first press on **Cancel run**.
pub(in crate::ui::scenes) fn confirm(state: &mut AppState) {
    menu(state);
    if let Some(run) = &mut state.active_run {
        run.confirm_cancel = Some(CancelQuestion { asked_at: 0.0 });
    }
}

/// The card of the state.
pub(in crate::ui::scenes) fn card(state: &mut AppState) {
    page(state, Moment::Reconnecting);
    state.hover_cards.show(CardKind::RunState, "run-page-state");
}
