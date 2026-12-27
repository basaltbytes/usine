use usine_rune_core::api::types::{
    Message, ProviderRetryView, ReconnectionView, RunDetailView, RunView, UpgradeWaitView,
};

use super::heading::verdict_for_run;

use crate::state::{AppState, full_time_label, machine_provider_label};

pub(crate) fn upgrade_wait_line(wait: &UpgradeWaitView) -> String {
    format!("Waiting for the upgrade restart to {}", wait.target)
}

/// The server's line for a running run whose server restarts: until its attempt resumed, and while
/// this app has no connection to the server.
pub(crate) fn reconnection_line<'a>(
    reconnection: Option<&'a ReconnectionView>,
    state: &AppState,
) -> Option<&'a str> {
    reconnection
        .filter(|view| view.active || !state.sse_live)
        .map(|view| view.line.as_str())
}

/// Whether the run has no attempt in progress, and gets none because its loop is paused.
pub(super) fn held_by_paused_loop(run: &RunView) -> bool {
    run.loop_paused
        && match run.state.as_str() {
            "Pending" | "Queued" => true,
            "Running" => run
                .attempts
                .last()
                .is_none_or(|attempt| attempt.outcome.is_some()),
            _ => false,
        }
}

/// A wait that takes precedence over the normal status and activity summary.
pub fn wait_line(detail: &RunDetailView) -> Option<String> {
    let run = &detail.run;
    if let Some(stop) = &detail.unconfirmed_stop {
        let earlier = if stop.run_id == run.id {
            ""
        } else {
            " of an earlier run"
        };
        return Some(format!(
            "Waiting for attempt {}{earlier} to stop on {}",
            stop.attempt_number, stop.worker
        ));
    }
    if let Some(wait) = &run.upgrade_wait {
        return Some(upgrade_wait_line(wait));
    }
    if held_by_paused_loop(run) {
        return Some("Held while the loop is paused".into());
    }
    run.machine_wait
        .as_ref()
        .map(|wait| format!("Waiting for {}: {}", wait.worker, wait.message))
        .or_else(|| run.reconnecting.as_ref().map(Message::plain))
}

pub(super) fn provider_retry_line(retry: &ProviderRetryView) -> String {
    let when = if retry.tested_by_another_run {
        "after another run's attempt tests the provider".to_owned()
    } else {
        format!("at {}", full_time_label(&retry.retry_at))
    };
    format!(
        "Provider at capacity: {} Next try: attempt {} {when}.",
        retry.message, retry.next_attempt
    )
}

/// What says more about the state of a run than its word in the header.
pub(super) fn state_sentence(detail: &RunDetailView, state: &AppState) -> Option<String> {
    let run = &detail.run;
    if matches!(run.state.as_str(), "AwaitingCi" | "HandedOff") {
        return None;
    }
    if let Some(line) = wait_line(detail) {
        return Some(line);
    }
    if run.state == "Queued"
        && let Some(machine) = &detail.machine
    {
        match machine.state.as_str() {
            "preparing" => return Some("Preparing the attempt image".into()),
            "creating" => {
                return Some(format!(
                    "Queued, creating a {} machine",
                    machine_provider_label(&machine.provider)
                ));
            }
            _ => {}
        }
    }
    if let Some(retry) = &run.provider_retry {
        return Some(provider_retry_line(retry));
    }
    if let Some(line) = reconnection_line(run.reconnection.as_ref(), state) {
        return Some(line.to_owned()).filter(|line| line != "Reconnecting");
    }
    match run.state.as_str() {
        "Queued" => Some("Queued, no free worker".into()),
        ended @ ("Succeeded" | "Failed" | "Canceled") => {
            let count = run.attempts.len();
            let ended = (count > 1).then(|| format!("{ended} after {count} attempts"));
            match (ended, named_outcome(run)) {
                (Some(ended), Some(outcome)) => Some(format!("{ended}: {outcome}")),
                (ended, outcome) => ended.or(outcome),
            }
        }
        _ => None,
    }
}

/// The outcome that a succeeded run named, as its verdict shows it.
fn named_outcome(run: &RunView) -> Option<String> {
    let verdict = verdict_for_run(run);
    (verdict.state == "outcome").then_some(verdict.label)
}

#[cfg(test)]
mod tests {
    use usine_rune_core::api::types::AttemptOutcomeView;

    use super::*;
    use crate::state::{AppState, scenes};
    use crate::ui::scenes::detail::sample_run_detail;

    fn mounted(name: &str) -> (AppState, RunDetailView) {
        let mut state = AppState::new(Default::default(), None);
        let (_, setup) = scenes().iter().find(|(id, _)| *id == name).unwrap();
        setup(&mut state);
        let detail = state.active_run.take().unwrap().detail.unwrap();
        (state, detail)
    }

    fn sentence(name: &str) -> Option<String> {
        let (state, detail) = mounted(name);
        state_sentence(&detail, &state)
    }

    /// Catches a wait whose reason is nowhere in the header, or that names the wrong machine.
    #[test]
    fn each_wait_says_what_it_waits_for() {
        for (scene, said) in [
            ("run-stopping", "Waiting for attempt 1 to stop on local"),
            (
                "run-earlier-stop",
                "Waiting for attempt 1 of an earlier run to stop on local",
            ),
            ("run-paused", "Held while the loop is paused"),
            ("run-creating", "Queued, creating a Hetzner machine"),
            ("run-preparing", "Preparing the attempt image"),
            (
                "run-quota",
                "Waiting for hetzner-pool: shared core limit exceeded",
            ),
            (
                "run-reattaching",
                "Reconnecting to the attempt on build_1 after a server restart. Last error: The machine can't be reached",
            ),
            ("run-upgrade", "Waiting for the upgrade restart to 0.12.0"),
            ("run-queued", "Queued, no free worker"),
            (
                "run-capacity-probe",
                "Provider at capacity: You've hit your limit Next try: attempt 1 after another run's attempt tests the provider.",
            ),
        ] {
            assert_eq!(sentence(scene).as_deref(), Some(said), "{scene}");
        }
    }

    #[test]
    fn a_paused_loop_holds_a_retry_but_not_the_attempt_in_progress() {
        let state = AppState::new(Default::default(), None);
        let mut detail = sample_run_detail();
        detail.run.loop_paused = true;
        assert_eq!(state_sentence(&detail, &state), None);
        detail.run.attempts.truncate(1);
        assert_eq!(
            state_sentence(&detail, &state).as_deref(),
            Some("Held while the loop is paused")
        );
    }

    #[test]
    fn reports_the_provider_refusal_and_local_retry_time() {
        use chrono::{Local, TimeZone};
        let (state, mut detail) = mounted("run-capacity");
        detail.run.provider_retry.as_mut().unwrap().retry_at = Local
            .with_ymd_and_hms(2026, 10, 29, 2, 4, 0)
            .unwrap()
            .to_rfc3339();
        assert_eq!(
            state_sentence(&detail, &state).as_deref(),
            Some(
                "Provider at capacity: Selected model is at capacity. Please try a different model. Next try: attempt 2 at 2026-10-29 02:04."
            )
        );
    }

    /// Catches a card that repeats the word of the state, and one that hides the outcome that a
    /// succeeded run named.
    #[test]
    fn an_ended_run_adds_its_attempts_and_its_outcome() {
        let state = AppState::new(Default::default(), None);
        let mut detail = sample_run_detail();
        detail.run.attempts[1].outcome = Some(AttemptOutcomeView::Succeeded {
            outcome: Some("changes-requested".into()),
        });
        for (status, attempts, said) in [
            (
                "Succeeded",
                2,
                Some("Succeeded after 2 attempts: Changes requested"),
            ),
            ("Failed", 2, Some("Failed after 2 attempts")),
            ("Canceled", 1, None),
            ("Pending", 0, None),
            ("Waiting", 0, None),
            ("AwaitingCi", 0, None),
        ] {
            detail.run.state = status.into();
            detail.run.attempts.truncate(attempts);
            assert_eq!(state_sentence(&detail, &state).as_deref(), said, "{status}");
        }
    }
}
