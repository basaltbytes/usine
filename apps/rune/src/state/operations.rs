use serde_json::{Map, Value};
use usine_rune_core::commands::AppCommand;

use super::AppState;

#[derive(Clone, Debug, PartialEq)]
pub struct OperationCall {
    pub label: String,
    pub operation: String,
    pub parameters: Map<String, Value>,
    pub repository: Option<String>,
}

impl OperationCall {
    fn run_id(&self) -> Option<&str> {
        self.parameters.get("runId")?.as_str()
    }

    fn same_target(&self, other: &Self) -> bool {
        if let Some(run) = self.run_id() {
            return other.run_id() == Some(run);
        }
        self.repository == other.repository && self.parameters == other.parameters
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
    pending: std::collections::HashMap<u64, OperationCall>,
    errors: Vec<(OperationCall, String)>,
}

impl Operations {
    pub fn status(&self, call: &OperationCall) -> OperationStatus<'_> {
        if let Some(active) = self
            .pending
            .values()
            .find(|active| active.same_target(call))
        {
            return if active.same_action(call) {
                OperationStatus::Pending
            } else {
                OperationStatus::Locked
            };
        }
        match self
            .errors
            .iter()
            .find(|(failed, _)| failed.same_action(call))
        {
            Some((_, message)) => OperationStatus::Failed(message),
            None => OperationStatus::Idle,
        }
    }

    pub(crate) fn begin(&mut self, call: OperationCall) -> Option<u64> {
        if self.status(&call).busy() {
            return None;
        }
        self.errors.retain(|(failed, _)| !failed.same_target(&call));
        self.next_id += 1;
        self.pending.insert(self.next_id, call);
        Some(self.next_id)
    }

    pub(super) fn clear_pending(&mut self) {
        self.pending.clear();
    }

    pub(super) fn clear(&mut self) {
        self.clear_pending();
        self.errors.clear();
    }

    pub(super) fn finish(&mut self, request_id: u64, error: Option<&str>) {
        if let Some(call) = self.pending.remove(&request_id)
            && let Some(message) = error
        {
            self.errors.push((call, message.to_owned()));
        }
    }
}

impl AppState {
    pub(crate) fn call_operation(&mut self, call: OperationCall) {
        let Some(request_id) = self.operations.begin(call.clone()) else {
            return;
        };
        let cmd = AppCommand::CallOperation {
            request_id,
            operation: call.operation,
            parameters: call.parameters,
            repository: call.repository,
            label: call.label,
        };
        if !self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            self.operations
                .finish(request_id, Some("The desktop app is disconnected."));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::Tx;
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{Action, Can, Message};
    use usine_rune_core::commands::{BackendEvent, ServerPhase};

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

        let retry = call("a", "retry");
        server.phase = ServerPhase::Starting;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server.clone()), &mut tx);
        assert!(matches!(
            state.operations.status(&retry),
            OperationStatus::Idle
        ));

        server.phase = ServerPhase::Ready;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server.clone()), &mut tx);
        state.trigger_operation_action(action("a", "retry"), &mut tx);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { .. })
        ));

        server.phase = ServerPhase::Error;
        state.apply_backend_event(BackendEvent::ServerStatusChanged(server), &mut tx);
        assert!(matches!(
            state.operations.status(&retry),
            OperationStatus::Idle
        ));
    }

    #[test]
    fn disconnected_send_fails_inline_and_instance_reset_drops_errors_and_locks() {
        let mut state = AppState::new(Default::default(), None);
        let retry = call("a", "retry");
        state.call_operation(retry.clone());
        assert!(matches!(
            state.operations.status(&retry),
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
            state.operations.status(&retry),
            OperationStatus::Idle
        ));
        assert!(matches!(
            state.operations.status(&other),
            OperationStatus::Idle
        ));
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
            state.operations.status(&call("b", "retry")),
            OperationStatus::Failed("Permission denied")
        ));
        assert!(matches!(
            state.operations.status(&call("b", "resolve")),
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
}
