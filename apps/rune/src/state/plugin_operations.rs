//! How the app stands with its read of the operations of the plugins.

use usine_rune_core::api::types::PluginOperationView;
use usine_rune_core::commands::AppCommand;

use super::AppState;

/// The error of the last read, and whether the operator asked to read again.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum PluginOperationsRead {
    /// No read failed since the last one that worked.
    #[default]
    Idle,
    Failed(String),
    /// Keeps the error of the read before, which stays on screen until the answer comes.
    Retrying(String),
}

impl PluginOperationsRead {
    pub fn error(&self) -> Option<&str> {
        match self {
            Self::Idle => None,
            Self::Failed(error) | Self::Retrying(error) => Some(error),
        }
    }

    pub fn retrying(&self) -> bool {
        matches!(self, Self::Retrying(_))
    }

    /// Goes back to the error when no answer to the retry can come anymore.
    pub(super) fn interrupt(&mut self) {
        if let Self::Retrying(error) = self {
            tracing::info!(
                operation = "LoadPluginOperations",
                reason = "The server disconnected",
                "Interrupted the retry of the read of the plugins' operations"
            );
            *self = Self::Failed(std::mem::take(error));
        }
    }
}

impl AppState {
    /// Reads the operations again after a failed read. Does nothing in any other state.
    pub fn retry_plugin_operations(&mut self) {
        let PluginOperationsRead::Failed(error) = &mut self.plugin_operations_read else {
            return;
        };
        self.plugin_operations_read = PluginOperationsRead::Retrying(std::mem::take(error));
        self.send(AppCommand::LoadPluginOperations);
    }

    /// Keeps the operations of the last read that worked when this one failed.
    pub(super) fn on_plugin_operations_loaded(
        &mut self,
        result: Result<Vec<PluginOperationView>, String>,
    ) {
        self.plugin_operations_read = match result {
            Ok(operations) => {
                self.plugin_operations = operations;
                PluginOperationsRead::Idle
            }
            Err(error) => PluginOperationsRead::Failed(error),
        };
    }
}
