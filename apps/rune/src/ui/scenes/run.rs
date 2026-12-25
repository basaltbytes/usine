use super::{detail::sample_run_detail, seed_ready_base};
use crate::state::{AppState, DisclosureState, OutlineSelection, Route, RunState};
use usine_rune_core::api::types::{
    AttemptOutcomeView, Can, FailureView, MachineQuotaWaitView, MachineView, PersonalTokenNotice,
    ProviderRetryView, ReconnectionView, RunDetailView, UnconfirmedStopView, UpgradeWaitView,
};

pub(super) fn waiting(
    state: &mut AppState,
    status: &str,
    configure: impl FnOnce(&mut RunDetailView),
) {
    seed_ready_base(state);
    let mut detail = sample_run_detail();
    detail.run.state = status.into();
    detail.run.attempts.clear();
    detail.run.pull_request_url = None;
    detail.run.can.intervene = Can::denied();
    detail.transcript.clear();
    detail.earlier_transcript.clear();
    detail.session_state.clear();
    detail.worker = None;
    detail.duration = Default::default();
    detail.usage = Default::default();
    configure(&mut detail);
    state.route = Route::RunDetail {
        project: Some("core".into()),
        run_id: detail.run.id.clone(),
    };
    state.active_run = Some(RunState::from_detail(detail));
}

pub(super) fn stopping(state: &mut AppState, earlier: bool) {
    waiting(state, "Running", |detail| {
        detail.unconfirmed_stop = Some(UnconfirmedStopView {
            run_id: if earlier {
                "run-141".into()
            } else {
                detail.run.id.clone()
            },
            attempt_number: 1,
            worker: "local".into(),
        });
    });
}

pub(super) fn machine(state: &mut AppState, phase: &str) {
    waiting(state, "Queued", |detail| {
        detail.machine = Some(MachineView {
            provider: "hetzner".into(),
            state: phase.into(),
            worker: "hetzner-pool".into(),
            run_id: Some(detail.run.id.clone()),
            attempt_id: None,
            id: None,
            since: detail.run.opened_at.clone(),
            attempts: 0,
        });
    });
}

pub(super) fn quota(state: &mut AppState) {
    waiting(state, "Running", |detail| {
        detail.run.machine_wait = Some(MachineQuotaWaitView {
            worker: "hetzner-pool".into(),
            message: "shared core limit exceeded".into(),
        });
    });
}

pub(super) fn upgrade(state: &mut AppState) {
    waiting(state, "Queued", |detail| {
        detail.run.upgrade_wait = Some(UpgradeWaitView {
            target: "0.12.0".into(),
            since: detail.run.opened_at.clone(),
        });
    });
}

/// The app lost the server that restarts, and keeps the run as it last read it.
pub(super) fn reconnecting(state: &mut AppState) {
    super::scene_run(state);
    state.sse_live = false;
    if let Some(detail) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
    {
        detail.run.reconnection = Some(ReconnectionView {
            line: "Reconnecting".into(),
            active: false,
        });
    }
}

/// The same run after the restart.
pub(super) fn resumed(state: &mut AppState) {
    reconnecting(state);
    state.sse_live = true;
    if let Some(attempt) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
        .and_then(|detail| detail.run.attempts.last_mut())
    {
        attempt.reattached_at = Some("2026-12-08T21:38:00Z".into());
        attempt.reattached_line = Some("Resumed; the command in progress was stopped".into());
    }
}

pub(super) fn capacity(state: &mut AppState, tested_by_another_run: bool) {
    waiting(
        state,
        if tested_by_another_run {
            "Pending"
        } else {
            "Running"
        },
        |detail| {
            detail.run.provider_retry = Some(ProviderRetryView {
                next_attempt: if tested_by_another_run { 1 } else { 2 },
                retry_at: "2026-10-29T02:04:00Z".into(),
                message: if tested_by_another_run {
                    "You've hit your limit".into()
                } else {
                    "Selected model is at capacity. Please try a different model.".into()
                },
                tested_by_another_run,
            });
        },
    );
}

pub(super) fn outcome(state: &str) -> Option<AttemptOutcomeView> {
    match state {
        "Succeeded" => Some(AttemptOutcomeView::Succeeded { outcome: None }),
        "Failed" => Some(AttemptOutcomeView::Failed {
            failure: FailureView::AgentFailure {
                message: "Attempt failed".to_owned(),
            },
            report: None,
            outcome: None,
        }),
        "Canceled" => Some(AttemptOutcomeView::Canceled),
        "AwaitingCi" => Some(AttemptOutcomeView::AwaitingCi),
        "HandedOff" => Some(AttemptOutcomeView::HandedOff),
        _ => None,
    }
}

pub(super) fn ended(state: &mut AppState, status: &str) {
    super::scene_run(state);
    if let Some(run) = &mut state.active_run
        && let Some(detail) = &mut run.detail
    {
        detail.run.state = status.into();
        detail.run.can = Default::default();
        detail.duration.running_since = None;
        detail.session_state.clear();
        if let Some(last) = detail.run.attempts.last_mut() {
            last.outcome = outcome(status);
            last.ended_at = Some("2026-12-08T21:40:00Z".into());
        }
        run.selection = Some(OutlineSelection::Task);
    }
}

pub(super) fn token(state: &mut AppState, permissions: &str) {
    super::scene_run(state);
    if let Some(detail) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
    {
        detail.personal_token = Some(PersonalTokenNotice {
            login: "operator".into(),
            permissions: permissions.into(),
        });
    }
}

pub(super) fn trigger(state: &mut AppState) {
    super::scene_run(state);
    if let Some(run) = &mut state.active_run
        && let Some(detail) = &mut run.detail
    {
        detail.event_payload = serde_json::json!({
            "number": 142,
            "title": "Stream transcript updates",
            "url": "https://github.com/acme/core/issues/142",
            "state": "OPEN",
            "labels": { "nodes": [{ "name": "ready" }] },
            "locked": false,
        });
        run.selection = Some(OutlineSelection::Event);
        run.raw_trigger_open = true;
    }
}

pub(super) fn long_output(state: &mut AppState, expanded: bool) {
    let mut output = "✓ transcript update received and applied\n".repeat(450);
    output.push_str("All updates processed.");
    open_output(state, output, expanded);
}

/// The ANSI colors, their bright and dim forms, dim text, and a pale color of 24 bits.
pub(super) fn ansi_output(state: &mut AppState) {
    let names = [
        "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    ];
    let line = |label: &str, codes: &str| {
        let words = names.iter().enumerate();
        let words = words.map(|(i, name)| format!(" \x1b[{codes}{i}m{name}\x1b[0m"));
        format!("{label}{}\n", words.collect::<String>())
    };
    let mut output = line("normal", "3") + &line("bright", "9") + &line("dim   ", "2;3");
    output.push_str("other  \x1b[2mdim\x1b[0m \x1b[38;2;166;227;161mtruecolor\x1b[0m\n");
    open_output(state, output, false);
}

/// Shows a run whose only tool call is open, with `output` as its result.
fn open_output(state: &mut AppState, output: String, show_all: bool) {
    ended(state, "Succeeded");
    if let Some(run) = &mut state.active_run
        && let Some(detail) = &mut run.detail
    {
        detail
            .transcript
            .retain(|event| event.payload["event"]["callId"] == "call-1");
        if let Some(finish) = detail.transcript.last_mut() {
            finish.payload["event"]["output"] = output.into();
        }
        run.selection = None;
        run.github_changes = None;
        let key = serde_json::json!(["att-142-2", "sess-1", "call-1"]).to_string();
        run.disclosures
            .insert(format!("burst:{key}"), DisclosureState::Open);
        if show_all {
            run.disclosures
                .insert(format!("full:{key}-out-0"), DisclosureState::Open);
        }
        run.disclosures.insert(key, DisclosureState::Open);
    }
}
