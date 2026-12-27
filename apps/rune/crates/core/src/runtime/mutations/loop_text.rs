use super::*;
use crate::api::types::ConfigurationRevisionView;

impl FetchCtx {
    /// Writes the YAML of the loop `name` over revision `expected`. If the configuration has a newer
    /// revision in which the loop is still `original`, writes it over that one. Fails with the error
    /// of the read if the app can't tell what `expected` stored.
    pub(super) async fn write_loop_text(
        &self,
        name: &str,
        expected: u64,
        original: LoopText,
        text: String,
        message: Option<String>,
    ) -> Result<ConfigurationRevisionView, ApiError> {
        let mut replacement = ConfigurationReplacement {
            expected,
            value: None,
            text: Some(text),
            message,
            save: Some(new_save_id()),
            position: None,
        };
        let refused = self
            .client
            .replace_configuration_entity("loop", name, &replacement)
            .await;
        if !matches!(refused, Err(ApiError::StaleRevision { .. })) {
            return refused;
        }
        let current = match self.client.configuration_entity("loop", name).await {
            Ok(current) => current,
            Err(err) => {
                warn!(loop_name = %name, expected, error = %err, "Failed to read the loop after a stale save");
                return refused;
            }
        };
        let original = match original {
            LoopText::Stored(text) => text,
            LoopText::Sent(_) => self.stored_loop_text(name, expected).await?,
        };
        if current.text != original {
            info!(loop_name = %name, expected, current = current.number, "The loop changed since the edit started");
            return refused;
        }
        info!(loop_name = %name, expected, current = current.number, "Saving over a newer revision with the same loop");
        replacement.expected = current.number;
        self.client
            .replace_configuration_entity("loop", name, &replacement)
            .await
    }

    /// Reads the text that a save of the loop `name` stored as `revision`.
    async fn stored_loop_text(&self, name: &str, revision: u64) -> Result<String, ApiError> {
        let key = ConfigurationEntityKey::new("loop", name);
        let stored = self
            .client
            .configuration_revision(revision, None)
            .await
            .and_then(|detail| {
                let change = detail.changes.into_iter().find(|change| change.key == key);
                change.and_then(|change| change.after_text).ok_or_else(|| {
                    ApiError::Protocol(format!("revision {revision} has no text of {name}"))
                })
            });
        if let Err(err) = &stored {
            warn!(loop_name = %name, revision, error = %err, "Failed to read the loop text that a save stored");
        }
        stored
    }
}
