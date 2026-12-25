//! The YAML editor of the loop drawer, and the revision that its text is based on.

use rune::TextEdit;
use tracing::info;
use usine_rune_core::api::types::{ConfigurationEntityView, ConfigurationView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::Focus;

use super::{DrawerEditorMode, LoopsUiState};

/// The source of a loop in one revision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LoopSource {
    number: u64,
    text: String,
}

impl LoopsUiState {
    fn latest_source(&self, id: &str) -> Option<LoopSource> {
        if let Some(saved) = self.saved_yaml.get(id) {
            return Some(saved.clone());
        }
        let (stored, _) = self.stored_loops.get(id)?;
        Some(LoopSource {
            number: stored.number,
            text: stored.text.clone(),
        })
    }

    pub fn is_yaml_dirty(&self) -> bool {
        self.drawer_mode == DrawerEditorMode::Yaml && self.yaml_edited()
    }

    /// Returns whether the member edited the drawer's YAML, also while the form shows.
    fn yaml_edited(&self) -> bool {
        self.drawer_loop.is_some()
            && self
                .yaml_base
                .as_ref()
                .is_some_and(|base| self.yaml_edit.text != base.text)
    }

    /// Returns the open loop if its YAML has edits, unless `config` shows that the loop is gone.
    pub(super) fn loop_with_edited_yaml(
        &self,
        config: Option<&ConfigurationView>,
    ) -> Option<String> {
        let id = self.drawer_loop.as_ref().filter(|_| self.yaml_edited())?;
        let exists = config.is_none_or(|config| {
            let mut loaded = config.loops.iter().map(|lp| &lp.name);
            let mut quarantined = config.quarantined_loops.iter().map(|lp| &lp.name);
            loaded.any(|name| name == id) || quarantined.any(|name| name == id)
        });
        if !exists {
            info!(loop_id = %id, "A loop with unsaved YAML was deleted");
        }
        exists.then(|| id.clone())
    }

    /// Fills the YAML editor and the form with the latest source of `loop_id`, without its edits.
    pub fn sync_drawer_buffers(&mut self, loop_id: &str) {
        match self.latest_source(loop_id) {
            Some(source) => self.load_yaml(source),
            None => {
                self.yaml_edit = TextEdit::default();
                self.yaml_base = None;
                self.yaml_sent.clear();
            }
        }
        self.sync_form_buffers(loop_id);
    }

    fn load_yaml(&mut self, source: LoopSource) {
        // The caret and the undo history stay when the text does.
        if self.yaml_edit.text != source.text {
            self.yaml_edit = TextEdit::new(source.text.clone());
        }
        self.yaml_base = Some(source);
        self.yaml_sent.clear();
    }

    /// Shows a revision of the open loop in the YAML editor. Edits that aren't based on it stay,
    /// with the revision that they started from, so that saving them reports the conflict.
    fn revise_yaml(&mut self, source: LoopSource) {
        if self.yaml_sent.contains(&source.text) {
            // The editor sent this text, so what the member typed since is based on it.
            self.yaml_base = Some(source);
        } else if !self.yaml_edited() || self.yaml_edit.text == source.text {
            self.load_yaml(source);
        } else if let Some(base) = &self.yaml_base
            && base.number != source.number
        {
            info!(
                loop_id = self.drawer_loop,
                base = base.number,
                revision = source.number,
                "Kept the unsaved YAML of an earlier revision"
            );
        }
    }

    /// Shows the loops of a new read in the open drawer, except where the member has edits.
    pub(super) fn refresh_drawer(&mut self) {
        let Some(open_id) = self.drawer_loop.clone() else {
            return;
        };
        if !self.stored_loops.contains_key(&open_id) {
            self.drawer_loop = None;
            self.writing_sheet_open = false;
            self.open_moment = None;
            self.open_moment_anchor = None;
            self.drawer_overlay = None;
            if matches!(&self.selected, Some(Focus::Loop(selected)) if *selected == open_id) {
                self.selected = None;
            }
            return;
        }
        if let Some(source) = self.latest_source(&open_id) {
            self.revise_yaml(source);
        }
        if !self.drafts.loops.contains_key(&open_id) {
            self.sync_form_buffers(&open_id);
        }
    }

    /// Returns the command that saves the YAML on screen, if it has edits.
    pub(in crate::ui::loops) fn yaml_save(&mut self, project: &str) -> Option<AppCommand> {
        if !self.is_yaml_dirty() {
            return None;
        }
        let name = self.drawer_loop.clone()?;
        let base = self.yaml_base.clone()?;
        let text = self.yaml_edit.text.clone();
        self.yaml_sent.push(text.clone());
        Some(AppCommand::SaveLoopText {
            project: project.to_owned(),
            name,
            expected: base.number,
            original_text: base.text,
            text,
            message: None,
        })
    }

    pub fn handle_loop_text_saved(
        &mut self,
        project: &str,
        name: String,
        revision: u64,
        text: String,
    ) {
        if self.project.as_deref() != Some(project)
            || self
                .saved_yaml
                .get(&name)
                .is_some_and(|saved| saved.number > revision)
        {
            return;
        }
        self.head_number = self.head_number.max(revision);
        self.save_errors.remove(&format!("loop:{name}"));
        self.loop_problems.remove(&name);
        self.check_errors.remove(&name);
        self.drafts.loops.remove(&name);
        let saved = LoopSource {
            number: revision,
            text,
        };
        let open = self.drawer_loop.as_ref() == Some(&name);
        if open {
            self.revise_yaml(saved.clone());
        }
        let stored = self.stored_loops.get(&name);
        if stored.is_none_or(|(stored, _)| stored.number < revision) {
            self.saved_yaml.insert(name, saved);
        } else if open {
            self.refresh_drawer();
        }
    }

    pub(super) fn reconcile_saved_yaml(&mut self, entity: &ConfigurationEntityView) {
        let id = &entity.key.identifier;
        if self
            .saved_yaml
            .get(id)
            .is_some_and(|saved| entity.number >= saved.number)
        {
            self.saved_yaml.remove(id);
            if !self.drafts.loops.contains_key(id) {
                self.drafts.reload_loop(entity);
            }
        }
    }
}
