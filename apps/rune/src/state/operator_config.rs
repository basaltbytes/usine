//! Applies what the operator writes in `config.json` by hand: key bindings and layout.

use std::fmt::Display;

use rune::Tx;
use tracing::warn;
use usine_rune_core::config::OperatorConfig;

use super::AppState;

impl AppState {
    /// Applies `config`, and names the entries that it left out in one notice. An unreadable file
    /// leaves the keys and the layout as they are.
    pub(super) fn apply_operator_config(
        &mut self,
        config: Result<OperatorConfig, String>,
        tx: &mut Tx,
    ) {
        let notice = match config {
            Ok(config) => {
                let keymap = self.commands.set_keymap(&config.keymap);
                let layout = self.slots.set_layout(&config.layout);
                self.load_missing_statistics();
                let notices = [skipped("keymap", &keymap), skipped("layout", &layout)];
                let notices: Vec<String> = notices.into_iter().flatten().collect();
                if notices.is_empty() {
                    return;
                }
                notices.join(" ")
            }
            Err(error) => format!("Can't read config.json: {error}."),
        };
        warn!(%notice, "Operator config not fully applied");
        self.push_toast_tx(notice, true, tx);
    }
}

fn skipped(object: &str, entries: &[impl Display]) -> Option<String> {
    let entries: Vec<String> = entries.iter().map(ToString::to_string).collect();
    (!entries.is_empty()).then(|| {
        format!(
            "Skipped in the config.json {object}: {}.",
            entries.join(", ")
        )
    })
}
