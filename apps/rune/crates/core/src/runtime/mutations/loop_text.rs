use super::*;

impl FetchCtx {
    /// Writes the YAML of the loop `name` over revision `expected`. If the configuration has a newer
    /// revision in which the loop is still `original`, writes it over that one. Returns the revision
    /// that it made, with the loop's YAML there. Fails with the error of the read if the app can't
    /// tell what `expected` stored.
    pub(super) async fn write_loop_text(
        &self,
        name: &str,
        expected: u64,
        original: LoopText,
        text: String,
        message: Option<String>,
    ) -> Result<(u64, LoopText), ApiError> {
        let mut replacement = ConfigurationReplacement {
            expected,
            value: None,
            text: Some(text.clone()),
            message,
            save: Some(new_save_id()),
            position: None,
        };
        let refusal = match self
            .client
            .replace_configuration_entity("loop", name, &replacement)
            .await
        {
            Ok(saved) => return Ok((saved.number, original.after_save(name, text, &saved))),
            Err(stale @ ApiError::StaleRevision { .. }) => stale,
            Err(err) => return Err(err),
        };
        let current = match self.client.configuration_entity("loop", name).await {
            Ok(current) => current,
            Err(err) => {
                warn!(loop_name = %name, expected, error = %err, "Failed to read the loop after a stale save");
                return Err(refusal);
            }
        };
        let original = match original {
            LoopText::Stored(text) => text,
            LoopText::Sent { saved_in, .. } => self.stored_loop_text(name, saved_in).await?,
        };
        if current.text != original {
            info!(loop_name = %name, expected, current = current.number, "The loop changed since the edit started");
            return Err(refusal);
        }
        info!(loop_name = %name, expected, current = current.number, "Saving over a newer revision with the same loop");
        replacement.expected = current.number;
        let saved = self
            .client
            .replace_configuration_entity("loop", name, &replacement)
            .await?;
        let stored = LoopText::Stored(original);
        Ok((saved.number, stored.after_save(name, text, &saved)))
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
