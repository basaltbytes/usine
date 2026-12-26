use usine_rune_core::api::types::{
    Message, ProviderRetryView, ReconnectionView, RunDetailView, UpgradeWaitView,
};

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
    if run.loop_paused
        && match run.state.as_str() {
            "Pending" | "Queued" => true,
            "Running" => run
                .attempts
                .last()
                .is_none_or(|attempt| attempt.outcome.is_some()),
            _ => false,
        }
    {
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

pub(super) fn run_state_line(detail: &RunDetailView) -> String {
    let run = &detail.run;
    match run.state.as_str() {
        "AwaitingCi" => return "Waiting for CI".into(),
        "HandedOff" => return "Handed off".into(),
        _ => {}
    }
    if let Some(line) = wait_line(detail) {
        return line;
    }
    if run.state == "Queued"
        && let Some(machine) = &detail.machine
    {
        match machine.state.as_str() {
            "preparing" => return "Preparing the attempt image".into(),
            "creating" => {
                return format!(
                    "Queued, creating a {} machine",
                    machine_provider_label(&machine.provider)
                );
            }
            _ => {}
        }
    }
    if let Some(retry) = &run.provider_retry {
        return provider_retry_line(retry);
    }

    let count = run.attempts.len();
    match run.state.as_str() {
        "Pending" => "Pending".into(),
        "Waiting" => "Waiting for approval".into(),
        "Queued" => "Queued, no free worker".into(),
        "Running" => format!(
            "Running, attempt {}",
            run.attempts.last().map_or(1, |a| a.number)
        ),
        "Succeeded" if count <= 1 => "Succeeded".into(),
        state @ ("Succeeded" | "Failed" | "Canceled") => match count {
            0 => state.into(),
            1 => format!("{state} after 1 attempt"),
            _ => format!("{state} after {count} attempts"),
        },
        _ => run.state.label_text(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{AppState, scenes};
    use crate::ui::scenes::detail::sample_run_detail;

    fn scene(name: &str) -> RunDetailView {
        let mut state = AppState::new(Default::default(), None);
        let (_, setup) = scenes().iter().find(|(id, _)| *id == name).unwrap();
        setup(&mut state);
        state.active_run.unwrap().detail.unwrap()
    }

    #[test]
    fn waits_for_its_own_attempt_to_stop() {
        assert_eq!(
            run_state_line(&scene("run-stopping")),
            "Waiting for attempt 1 to stop on local"
        );
    }

    #[test]
    fn identifies_an_earlier_runs_attempt() {
        assert_eq!(
            run_state_line(&scene("run-earlier-stop")),
            "Waiting for attempt 1 of an earlier run to stop on local"
        );
    }

    #[test]
    fn a_paused_loop_holds_a_queued_run() {
        assert_eq!(
            run_state_line(&scene("run-paused")),
            "Held while the loop is paused"
        );
    }

    #[test]
    fn a_paused_loop_holds_a_retry_after_failure() {
        let mut detail = sample_run_detail();
        detail.run.loop_paused = true;
        detail.run.attempts.truncate(1);
        assert_eq!(run_state_line(&detail), "Held while the loop is paused");
    }

    #[test]
    fn a_paused_loop_keeps_the_live_attempt_running() {
        let mut detail = sample_run_detail();
        detail.run.loop_paused = true;
        detail.run.attempts.remove(0);
        detail.run.attempts[0].number = 1;
        assert_eq!(run_state_line(&detail), "Running, attempt 1");
    }

    #[test]
    fn reports_the_latest_attempt_number() {
        assert_eq!(run_state_line(&sample_run_detail()), "Running, attempt 2");
    }

    #[test]
    fn names_the_machine_provider() {
        assert_eq!(
            run_state_line(&scene("run-creating")),
            "Queued, creating a Hetzner machine"
        );
    }

    #[test]
    fn distinguishes_image_preparation_from_machine_creation() {
        assert_eq!(
            run_state_line(&scene("run-preparing")),
            "Preparing the attempt image"
        );
    }

    #[test]
    fn names_the_worker_and_quota_refusal() {
        assert_eq!(
            run_state_line(&scene("run-quota")),
            "Waiting for hetzner-pool: shared core limit exceeded"
        );
    }

    #[test]
    fn shows_the_servers_sentence_without_escapes_while_reconnecting() {
        assert_eq!(
            run_state_line(&scene("run-reattaching")),
            "Reconnecting to the attempt on build_1 after a server restart. Last error: The machine can't be reached"
        );
    }

    #[test]
    fn names_the_upgrade_target() {
        assert_eq!(
            run_state_line(&scene("run-upgrade")),
            "Waiting for the upgrade restart to 0.12.0"
        );
    }

    #[test]
    fn reports_the_provider_refusal_and_local_retry_time() {
        use chrono::{Local, TimeZone};
        let mut detail = scene("run-capacity");
        detail.run.provider_retry.as_mut().unwrap().retry_at = Local
            .with_ymd_and_hms(2026, 10, 29, 2, 4, 0)
            .unwrap()
            .to_rfc3339();
        assert_eq!(
            run_state_line(&detail),
            "Provider at capacity: Selected model is at capacity. Please try a different model. Next try: attempt 2 at 2026-10-29 02:04."
        );
    }

    #[test]
    fn another_runs_provider_test_replaces_the_scheduled_time() {
        assert_eq!(
            run_state_line(&scene("run-capacity-probe")),
            "Provider at capacity: You've hit your limit Next try: attempt 1 after another run's attempt tests the provider."
        );
    }

    #[test]
    fn reports_ordinary_states_and_attempt_counts() {
        let mut detail = sample_run_detail();
        for (status, attempts, expected) in [
            ("Succeeded", 2, "Succeeded after 2 attempts"),
            ("Canceled", 2, "Canceled after 2 attempts"),
            ("Failed", 1, "Failed after 1 attempt"),
            ("Succeeded", 1, "Succeeded"),
            ("Canceled", 0, "Canceled"),
            ("Pending", 0, "Pending"),
            ("Waiting", 0, "Waiting for approval"),
            ("Queued", 0, "Queued, no free worker"),
            ("Running", 0, "Running, attempt 1"),
            ("AwaitingCi", 0, "Waiting for CI"),
            ("HandedOff", 0, "Handed off"),
        ] {
            detail.run.state = status.into();
            detail.run.attempts.truncate(attempts);
            assert_eq!(run_state_line(&detail), expected);
        }
    }
}
