//! Applies what the operator writes in `config.json` by hand: key bindings and layout.

use std::fmt::Display;

use rune::Tx;
use tracing::warn;
use usine_rune_core::config::OperatorConfig;

use super::AppState;
use crate::commands::SkippedBinding;
use crate::slots::SkippedEntry;

impl AppState {
    /// Applies `config`, and names the entries that it left out in one notice. An unreadable file
    /// leaves the keys and the layout as they are.
    pub(super) fn apply_operator_config(
        &mut self,
        config: Result<OperatorConfig, String>,
        tx: &mut Tx,
    ) {
        match config {
            Ok(config) => {
                let keymap = self.commands.set_keymap(&config.keymap);
                let layout = self.slots.set_layout(&config.layout);
                // The app's own commands and entries are all registered by now. A host that loads
                // scripts after this passes these to `notify_skipped`, and calls
                // `report_unknown_ids` once the scripts have registered theirs.
                self.report(keymap, layout, tx);
            }
            Err(error) => self.notify(format!("Can't read config.json: {error}."), tx),
        }
    }

    /// Names the entries of `config.json` that don't fit any command or slot entry registered by
    /// now, in one notice. A script host calls this after it loaded the scripts. The log also
    /// names the key bindings of the app and the scripts that have no effect.
    pub fn report_unknown_ids(&mut self, tx: &mut Tx) {
        self.report(Vec::new(), Vec::new(), tx);
    }

    fn report(
        &mut self,
        mut keymap: Vec<SkippedBinding>,
        mut layout: Vec<SkippedEntry>,
        tx: &mut Tx,
    ) {
        for binding in self.commands.unresolved_in_code() {
            warn!(%binding, "Key binding from code has no effect");
        }
        keymap.extend(self.commands.unresolved());
        layout.extend(self.slots.unresolved());
        self.notify_skipped(&keymap, &layout, tx);
    }

    fn notify_skipped(&mut self, keymap: &[SkippedBinding], layout: &[SkippedEntry], tx: &mut Tx) {
        let notices = [skipped("keymap", keymap), skipped("layout", layout)];
        let notices: Vec<String> = notices.into_iter().flatten().collect();
        if !notices.is_empty() {
            self.notify(notices.join(" "), tx);
        }
    }

    fn notify(&mut self, notice: String, tx: &mut Tx) {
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
