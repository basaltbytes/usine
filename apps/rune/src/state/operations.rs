use serde_json::{Map, Value};
use tracing::info;
use usine_rune_core::api::types::{Action, NeedView};
use usine_rune_core::commands::AppCommand;

use super::AppState;
use super::attention::DISCONNECTED;
use crate::commands::{CommandCall, ids};
use crate::ui::overview_needs::asks_to_cancel_run_of;

#[derive(Clone, Debug, PartialEq)]
pub struct OperationCall {
    pub label: String,
    pub operation: String,
    pub parameters: Map<String, Value>,
    pub repository: Option<String>,
}

/// Writes a string bare unless it could be taken for another value or run into the next one.
/// Everything else is JSON.
fn readable(value: &Value) -> String {
    match value {
        Value::String(text)
            if !text.is_empty()
                && !text.contains(['&', '=', '"'])
                && serde_json::from_str::<Value>(text).is_err() =>
        {
            text.clone()
        }
        _ => with_sorted_keys(value).to_string(),
    }
}

fn with_sorted_keys(value: &Value) -> Value {
    match value {
        Value::Object(fields) => {
            let mut fields: Vec<(&String, &Value)> = fields.iter().collect();
            fields.sort_by_key(|(name, _)| *name);
            let fields = fields.into_iter();
            Value::Object(
                fields
                    .map(|(k, v)| (k.clone(), with_sorted_keys(v)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.iter().map(with_sorted_keys).collect()),
        _ => value.clone(),
    }
}

impl OperationCall {
    /// Names this operation on the entry `need` for a key binding, with everything that sets it
    /// apart from another choice there: `usine.pick_outcome/need-9?outcome=ship&runId=run-9`.
    fn command_target(&self, need: &str) -> String {
        let mut details = self.readable_parameters();
        details.extend(self.repository.iter().map(|name| format!("@{name}")));
        let mut target = format!("{}/{need}", self.operation);
        for (index, detail) in details.iter().enumerate() {
            target.push(if index == 0 { '?' } else { '&' });
            target.push_str(detail);
        }
        target
    }

    /// Returns the parameters as `name=value`. The server can send them in any order, so they are
    /// sorted.
    pub(crate) fn readable_parameters(&self) -> Vec<String> {
        let parameters = self.parameters.iter();
        let mut readable: Vec<String> = parameters
            .map(|(name, value)| format!("{name}={}", readable(value)))
            .collect();
        readable.sort();
        readable
    }

    /// Returns the page command of this operation's button on the entry `need`. An operation that
    /// has no command of its own is a `need.operate`.
    pub(crate) fn need_command(&self, need: &str) -> CommandCall {
        let outcome = self.parameters.get("outcome").and_then(Value::as_str);
        match (self.operation.as_str(), outcome) {
            ("usine.approve", _) => ids::NEED_APPROVE.on(need),
            ("usine.reset_cycle_budget", _) => ids::NEED_RESET_BUDGET.on(need),
            ("usine.retry", _) => ids::NEED_RETRY.on(need),
            ("usine.apply_ci_labels", _) => ids::NEED_APPLY_CI_LABELS.on(need),
            ("usine.pick_outcome", Some(outcome)) => {
                ids::NEED_PICK_OUTCOME.on(format!("{outcome}/{need}"))
            }
            ("usine.discard_leftovers", _) => ids::NEED_DISCARD_LEFTOVERS.on(need),
            _ => ids::NEED_OPERATE.on(self.command_target(need)),
        }
    }

    /// Whether this operation acts on the run `run` or on the cycle-budget ask `ask`.
    pub(super) fn acts_on(&self, run: Option<&str>, ask: Option<&str>) -> bool {
        let names = |parameter: &str, id: Option<&str>| {
            id.is_some() && self.parameters.get(parameter).and_then(Value::as_str) == id
        };
        names("runId", run) || names("askId", ask)
    }

    /// Whether this operation is a button of the notice of `need`.
    pub(super) fn is_button_of(&self, need: &NeedView) -> bool {
        let is_button = |action: &Action| match action {
            Action::Operation {
                operation,
                parameters,
                repository,
                ..
            } => {
                *operation == self.operation
                    && *parameters == self.parameters
                    && *repository == self.repository
            }
            Action::Open { .. } | Action::Unknown => false,
        };
        need.actions().iter().any(is_button)
    }

    /// Whether this operation acts on the run or the cycle-budget ask of `need`, or is a button of
    /// its notice.
    pub(super) fn belongs_to(&self, need: &NeedView) -> bool {
        self.acts_on(need.run_id(), need.ask_id()) || self.is_button_of(need)
    }

    fn run_id(&self) -> Option<&str> {
        self.parameters.get("runId")?.as_str()
    }

    /// The run that this operation approves.
    pub(super) fn approved_run(&self) -> Option<&str> {
        self.run_id().filter(|_| self.operation == "usine.approve")
    }

    fn ask_id(&self) -> Option<&str> {
        self.parameters.get("askId")?.as_str()
    }

    fn same_action(&self, other: &Self) -> bool {
        self.operation == other.operation
            && self.repository == other.repository
            && self.parameters == other.parameters
    }
}

pub enum OperationStatus<'a> {
    Idle,
    Pending,
    Locked,
    Failed(&'a str),
}

impl OperationStatus<'_> {
    pub fn busy(&self) -> bool {
        matches!(self, Self::Pending | Self::Locked)
    }
}

#[derive(Default)]
pub(crate) struct Operations {
    next_id: u64,
    pending: std::collections::HashMap<u64, PendingOperation>,
    errors: Vec<(OperationCall, String)>,
}

struct PendingOperation {
    call: OperationCall,
    /// The runs that stay busy until the result.
    runs: Vec<String>,
}

enum PendingAction<'a> {
    BuiltIn,
    Operation(&'a OperationCall),
}

impl AppState {
    fn pending_run(&self, run: &str) -> Option<PendingAction<'_>> {
        if self.board_ui.pending_run_actions.contains_key(run)
            || self
                .pending_needs
                .iter()
                .any(|action| action.run_id() == Some(run))
        {
            return Some(PendingAction::BuiltIn);
        }
        self.operations
            .pending
            .values()
            .find(|pending| pending.runs.iter().any(|id| id == run))
            .map(|pending| PendingAction::Operation(&pending.call))
    }

    /// The run that `call` names. For a call that names none, such as a workflow rerun, the runs of
    /// the entries that offer it.
    fn runs_of(&self, call: &OperationCall) -> Vec<String> {
        if let Some(run) = call.run_id() {
            return vec![run.to_owned()];
        }
        let offering = self.needs().filter(|need| call.belongs_to(need));
        offering
            .filter_map(|need| need.run_id().map(str::to_owned))
            .collect()
    }

    pub fn run_busy(&self, run: &str) -> bool {
        self.pending_run(run).is_some()
    }

    /// Whether `a` and `b` wait for each other: they are the same call, they act on the same run or
    /// cycle-budget ask, or one entry offers both.
    fn share_a_lock(&self, a: &OperationCall, b: &OperationCall) -> bool {
        a.same_action(b)
            || a.acts_on(b.run_id(), b.ask_id())
            || self
                .needs()
                .any(|need| a.belongs_to(need) && b.belongs_to(need))
    }

    /// Whether an operation of the entry `need` waits for its result.
    pub(super) fn need_operation_pending(&self, need: &NeedView) -> bool {
        let mut pending = self.operations.pending.values();
        pending.any(|pending| pending.call.belongs_to(need))
    }

    /// Whether an operation that approves `run` waits for its result.
    pub(super) fn approval_operation_pending(&self, run: &str) -> bool {
        let mut pending = self.operations.pending.values();
        pending.any(|pending| pending.call.approved_run() == Some(run))
    }

    /// Whether `call` approves a run while the window asks whether to cancel it.
    fn waits_for_cancel_answer(&self, call: &OperationCall) -> bool {
        let run = call.approved_run();
        run.is_some()
            && self
                .needs()
                .any(|need| need.run_id() == run && asks_to_cancel_run_of(self, need))
    }

    pub fn operation_status(&self, call: &OperationCall) -> OperationStatus<'_> {
        if self.waits_for_cancel_answer(call) {
            return OperationStatus::Locked;
        }
        let pending = match call.run_id() {
            Some(run) => self.pending_run(run),
            None => self
                .operations
                .pending
                .values()
                .find(|pending| self.share_a_lock(&pending.call, call))
                .map(|pending| PendingAction::Operation(&pending.call))
                .or_else(|| {
                    self.need_action_pending(call)
                        .then_some(PendingAction::BuiltIn)
                }),
        };
        match pending {
            Some(PendingAction::Operation(active)) if active.same_action(call) => {
                OperationStatus::Pending
            }
            Some(_) => OperationStatus::Locked,
            None => match self
                .operations
                .errors
                .iter()
                .find(|(failed, _)| failed.same_action(call))
            {
                Some((_, message)) => OperationStatus::Failed(message),
                None => OperationStatus::Idle,
            },
        }
    }

    pub(crate) fn begin_operation(&mut self, call: OperationCall) -> Option<u64> {
        let runs = self.runs_of(&call);
        if self.operation_status(&call).busy() || runs.iter().any(|run| self.run_busy(run)) {
            return None;
        }
        let mut errors = std::mem::take(&mut self.operations.errors);
        errors.retain(|(failed, _)| !self.share_a_lock(failed, &call));
        let operations = &mut self.operations;
        operations.errors = errors;
        operations.next_id += 1;
        let pending = PendingOperation { call, runs };
        operations.pending.insert(operations.next_id, pending);
        Some(operations.next_id)
    }
}

impl Operations {
    pub(super) fn clear(&mut self) {
        self.pending.clear();
        self.errors.clear();
    }

    /// Ends the call `request_id` and returns it. Keeps `error` for its button.
    fn finish(&mut self, request_id: u64, error: Option<&str>) -> Option<OperationCall> {
        let PendingOperation { call, .. } = self.pending.remove(&request_id)?;
        if let Some(message) = error {
            self.errors.push((call.clone(), message.to_owned()));
        }
        Some(call)
    }
}

impl AppState {
    pub(super) fn clear_pending_actions(&mut self) {
        if let Some(run) = &mut self.active_run {
            run.reader.interrupt_paging();
        }
        for run in self.runs_for_update() {
            if std::mem::take(&mut run.composer_sending) {
                run.composer_error =
                    Some("Connection lost. Check the transcript before you send again.".to_owned());
            }
            run.composer_settling = false;
        }
        self.operations.pending.clear();
        self.pending_needs.clear();
        self.board_ui.pending_run_actions.clear();
        self.board_ui.run_again_from.clear();
        self.retain_run_edits(|_, form| {
            form.submitting = false;
            true
        });
    }

    /// Ends the call `request_id`. `error` tells why it failed.
    pub(super) fn finish_operation(&mut self, request_id: u64, error: Option<&str>) {
        let Some(call) = self.operations.finish(request_id, error) else {
            return;
        };
        match (error, call.approved_run()) {
            (None, _) => self.drop_settled(&call),
            (Some(reason), Some(run)) => self.approval_failed(run, reason.to_owned()),
            (Some(_), None) => {}
        }
    }

    pub(crate) fn call_operation(&mut self, call: OperationCall) {
        let Some(request_id) = self.begin_operation(call.clone()) else {
            info!(
                operation = call.operation,
                "Sent no operation: its entry or run is busy, or asks whether to cancel"
            );
            return;
        };
        if let Some(run) = call.approved_run() {
            self.forget_refusal(run);
        }
        let cmd = AppCommand::CallOperation {
            request_id,
            operation: call.operation,
            parameters: call.parameters,
            repository: call.repository,
            label: call.label,
        };
        if !self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            self.finish_operation(request_id, Some(DISCONNECTED));
        }
        self.sync_presence();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::NeedAction;
    use rune::Tx;
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{Can, Message};
    use usine_rune_core::commands::{BackendEvent, RunActionKind, ServerPhase};

    fn call(run: &str, operation: &str) -> OperationCall {
        OperationCall {
            operation: operation.to_owned(),
            label: operation.to_owned(),
            repository: None,
            parameters: Map::from_iter([
                ("runId".to_owned(), json!(run)),
                ("force".to_owned(), json!(operation == "retry")),
            ]),
        }
    }

    fn action(run: &str, operation: &str) -> Action {
        let call = call(run, operation);
        Action::Operation {
            operation: call.operation,
            label: call.label,
            repository: call.repository,
            parameters: call.parameters,
            can: Can::allowed(),
            confirm: false,
        }
    }

    #[test]
    fn restart_in_the_same_directory_releases_calls_without_a_result() {
        let (sender, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(Default::default(), Some(sender));
        let mut tx = Tx::at(0.0);
        let mut server = state.server.clone();
        server.phase = ServerPhase::Ready;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server.clone()), &mut tx);
        state.trigger_operation_action(action("a", "retry"), &mut tx);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));

        state.start_need_action(NeedAction::Cancel("b".into()));
        assert!(matches!(rx.try_recv(), Ok(AppCommand::RunAction { .. })));
        let retry = call("a", "retry");
        server.phase = ServerPhase::Starting;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server.clone()), &mut tx);
        assert!(matches!(
            state.operation_status(&retry),
            OperationStatus::Idle
        ));

        server.phase = ServerPhase::Ready;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server.clone()), &mut tx);
        state.trigger_operation_action(action("a", "retry"), &mut tx);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));

        state.call_operation(call("b", "pick"));
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));

        server.phase = ServerPhase::Error;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server), &mut tx);
        assert!(matches!(
            state.operation_status(&retry),
            OperationStatus::Idle
        ));
    }

    #[test]
    fn disconnected_send_fails_inline_and_instance_reset_drops_errors_and_locks() {
        let mut state = AppState::new(Default::default(), None);
        let retry = call("a", "retry");
        state.call_operation(retry.clone());
        assert!(matches!(
            state.operation_status(&retry),
            OperationStatus::Failed("The desktop app is disconnected.")
        ));

        let (sender, mut rx) = mpsc::unbounded_channel();
        state.cmd_tx = Some(sender);
        let other = call("b", "retry");
        state.call_operation(other.clone());
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));
        state.reset_instance_state();
        assert!(matches!(
            state.operation_status(&retry),
            OperationStatus::Idle
        ));
        assert!(matches!(
            state.operation_status(&other),
            OperationStatus::Idle
        ));
    }

    #[test]
    fn run_lock_rejects_stale_presses_in_both_directions_but_allows_other_runs() {
        let (sender, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(Default::default(), Some(sender));
        state.start_need_action(NeedAction::Cancel("a".into()));
        assert!(matches!(rx.try_recv(), Ok(AppCommand::RunAction { run_id, .. }) if run_id == "a"));
        state.call_operation(call("a", "pick"));
        assert!(rx.try_recv().is_err());

        state.call_operation(call("b", "pick"));
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));
        state.start_need_action(NeedAction::Cancel("b".into()));
        // The board's menu runs these two.
        state.start_run_action("b", RunActionKind::Retry, "Retrying…");
        state.run_again_unchanged("b", None, None);
        assert!(rx.try_recv().is_err());

        state.run_again_unchanged("c", None, Some("item".into()));
        assert!(
            matches!(rx.try_recv(), Ok(AppCommand::RunAgainUnchanged { run_id, .. }) if run_id == "c")
        );
        state.call_operation(call("c", "usine.run_again"));
        assert!(rx.try_recv().is_err());

        // An action without a run has no run that locks it.
        let undo = NeedAction::Undo {
            id: "worker".into(),
            revision: "v".into(),
            run_id: None,
        };
        assert!(state.start_need_action(undo.clone()));
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::UndoDismissNeed { .. })
        ));
        assert!(!state.start_need_action(undo));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn double_click_and_sibling_actions_wait_for_their_own_run_result() {
        let (sender, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(Default::default(), Some(sender));
        let mut tx = Tx::at(0.0);
        let mut next_request = || {
            let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
                panic!("expected an operation");
            };
            request_id
        };
        state.trigger_operation_action(action("a", "retry"), &mut tx);
        let a = next_request();
        state.trigger_operation_action(action("b", "retry"), &mut tx);
        let b = next_request();
        let result = |request_id, result| BackendEvent::OperationResult {
            request_id,
            operation: "retry".into(),
            label: "Retry".into(),
            result,
        };
        state.apply_backend_event(result(b, Err("Permission denied".into())), &mut tx);
        assert!(matches!(
            state.operation_status(&call("b", "retry")),
            OperationStatus::Failed("Permission denied")
        ));
        assert!(matches!(
            state.operation_status(&call("b", "resolve")),
            OperationStatus::Idle
        ));
        state.trigger_operation_action(action("a", "retry"), &mut tx);
        state.trigger_operation_action(action("a", "resolve"), &mut tx);
        assert!(rx.try_recv().is_err());
        state.trigger_operation_action(action("b", "retry"), &mut tx);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));
        state.apply_backend_event(result(a, Ok(Message::default())), &mut tx);
        state.trigger_operation_action(action("a", "resolve"), &mut tx);
        assert!(
            matches!(rx.try_recv(), Ok(AppCommand::CallOperation { operation, .. }) if operation == "resolve")
        );
    }

    /// Catches a result that shows no toast, or a second one.
    #[test]
    fn the_result_of_an_operation_shows_one_toast() {
        for (result, title) in [
            (Ok(Message::default()), "Retry completed"),
            (Err("Refused".to_owned()), "Retry failed: Refused"),
        ] {
            let (sender, mut rx) = mpsc::unbounded_channel();
            let mut state = AppState::new(Default::default(), Some(sender));
            state.call_operation(call("a", "retry"));
            let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
                panic!("expected an operation");
            };
            let event = BackendEvent::OperationResult {
                request_id,
                operation: "retry".into(),
                label: "Retry".into(),
                result,
            };
            state.apply_backend_event(event, &mut Tx::at(0.0));
            let toasts = state.toast_stack.entries().iter();
            let titles: Vec<_> = toasts.map(|toast| toast.options.title.as_str()).collect();
            assert_eq!(titles, [title]);
        }
    }
}
