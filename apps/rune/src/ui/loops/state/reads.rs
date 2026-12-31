//! What the app knows about each stored loop: its last read, and the saves and revisions that this
//! read doesn't have.

use std::collections::HashSet;

use tracing::{info, warn};
use usine_rune_core::api::types::{ConfigurationEntityView, ConfigurationView, LoopFileView};
use usine_rune_core::flow::{
    FlowLoop, FlowStream, Focus, LoopText, StoredEntity, is_on_canvas, read_flow_loop, same_label,
};

use super::LoopsUiState;
use super::yaml::YamlRevision;

/// Why the form can't show the current revision of a loop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::ui::loops) struct UnreadableForm {
    pub number: u64,
    pub error: String,
}

fn is_quarantined(id: &str, config: Option<&ConfigurationView>) -> bool {
    config.is_some_and(|config| {
        let mut entries = config.quarantined_loops.iter();
        entries.any(|entry| entry.name == id)
    })
}

impl LoopsUiState {
    /// Takes in a read of the project's loops. A loop that the read lacks stays while the drawer
    /// shows it or it has a draft, unless another member deleted it and nothing is unsaved.
    pub(super) fn store_read_loops(
        &mut self,
        entities: Vec<ConfigurationEntityView>,
        head_number: u64,
        config: Option<&ConfigurationView>,
    ) {
        let mut previous = std::mem::take(&mut self.stored_loops);
        self.deleted.clear();
        for entity in entities {
            let id = entity.key.identifier.clone();
            if !self.store_read_loop(&entity)
                && self.holds_open(&id)
                && let Some(kept) = previous.remove(&id)
            {
                self.stored_loops.insert(id, kept);
            }
        }
        let listed: Option<HashSet<&str>> = config.map(|config| {
            let loops = config.loops.iter().map(|entry| entry.name.as_str());
            let quarantined = config.quarantined_loops.iter();
            loops
                .chain(quarantined.map(|entry| entry.name.as_str()))
                .collect()
        });
        for (id, kept) in previous {
            if self.stored_loops.contains_key(&id) || !self.holds_open(&id) {
                continue;
            }
            // A read from before the loop's last revision doesn't tell whether it still exists.
            let deleted = head_number > self.known_revision(&id, &kept.0)
                && listed
                    .as_ref()
                    .is_some_and(|listed| !listed.contains(id.as_str()));
            if deleted {
                let unsaved = self.has_unsaved_loop(&id);
                info!(loop_id = %id, unsaved, "Another member deleted the loop");
                if !unsaved {
                    continue;
                }
                self.deleted.insert(id.clone());
            } else {
                info!(loop_id = %id, "Kept the loop that the read lacks");
            }
            self.stored_loops.insert(id, kept);
        }
        let stored = &self.stored_loops;
        self.saved_forms.retain(|id, _| stored.contains_key(id));
        self.unreadable.retain(|id, _| stored.contains_key(id));
        self.newer_yaml.retain(|id, _| stored.contains_key(id));
    }

    /// Returns the loop that was asked for and that no read has, because the running configuration
    /// doesn't load it: it's quarantined, or waits for a restart.
    pub(crate) fn unloaded_drawer(&self, config: Option<&ConfigurationView>) -> Option<String> {
        let id = self.drawer_loop.as_ref()?;
        self.is_unloaded(id, config).then(|| id.clone())
    }

    /// Returns whether the loop has no drawer, only a source: the running configuration doesn't load
    /// it, and no read has it.
    pub(crate) fn is_unloaded(&self, id: &str, config: Option<&ConfigurationView>) -> bool {
        config.is_some_and(|config| config.loops.iter().all(|entry| entry.name != id))
            && !self.stored_loops.contains_key(id)
    }

    /// Forgets the loop whose source the next read of the project would open.
    pub(crate) fn forget_unloaded_drawer(&mut self, config: Option<&ConfigurationView>) {
        if let Some(id) = self.unloaded_drawer(config) {
            info!(loop_id = %id, "Forgot the loop that waited for a read to open its source");
            self.close_drawer();
        }
    }

    /// Like [`Self::forget_unloaded_drawer`], if that loop is `id`.
    pub(crate) fn forget_unloaded_loop(&mut self, id: &str, config: Option<&ConfigurationView>) {
        if self.drawer_loop.as_deref() == Some(id) {
            self.forget_unloaded_drawer(config);
        }
    }

    /// Returns whether the drawer shows the loop or its form has a draft.
    fn holds_open(&self, id: &str) -> bool {
        self.drawer_loop.as_deref() == Some(id) || self.drafts.loops.contains_key(id)
    }

    fn has_unsaved_loop(&self, id: &str) -> bool {
        self.drafts.loops.contains_key(id)
            || self.drawer_loop.as_deref() == Some(id) && self.is_yaml_dirty()
    }

    /// Returns the loops that another member deleted while this one has unsaved changes to them.
    pub(in crate::ui::loops) fn deleted_unsaved(&self) -> impl Iterator<Item = &str> {
        self.deleted
            .iter()
            .map(String::as_str)
            .filter(|id| self.has_unsaved_loop(id))
    }

    /// Forgets the deleted loops whose unsaved changes are gone.
    pub(in crate::ui::loops) fn forget_clean_deleted(&mut self) {
        let clean = self.deleted.iter().filter(|id| !self.has_unsaved_loop(id));
        for id in clean.cloned().collect::<Vec<_>>() {
            info!(loop_id = %id, "Forgot the deleted loop: its changes are discarded");
            self.forget_loop(&id);
        }
    }

    /// Returns the newest revision of the loop that a read or a save delivered.
    fn known_revision(&self, id: &str, read: &StoredEntity) -> u64 {
        let form = self.saved_forms.get(id).map(|(saved, _)| saved.number);
        let yaml = self.newer_yaml.get(id).map(|yaml| yaml.number);
        read.number
            .max(form.unwrap_or_default())
            .max(yaml.unwrap_or_default())
    }

    /// Stores a loop as the server returned it. Returns `false` if the form can't show it: its YAML
    /// is then the only thing that is stored.
    pub(super) fn store_read_loop(&mut self, entity: &ConfigurationEntityView) -> bool {
        let id = &entity.key.identifier;
        self.deleted.remove(id);
        let flow = match read_flow_loop(id, &entity.value) {
            Ok(flow) => flow,
            Err(error) => {
                warn!(loop_id = %id, %error, "The form can't show the loop's revision");
                let number = entity.number;
                let text = LoopText::Stored(entity.text.clone());
                self.newer_yaml
                    .insert(id.clone(), YamlRevision { number, text });
                self.unreadable
                    .insert(id.clone(), UnreadableForm { number, error });
                return false;
            }
        };
        self.unreadable.remove(id);
        let number = entity.number;
        self.saved_forms
            .retain(|saved, (form, _)| saved != id || form.number > number);
        if self
            .newer_yaml
            .get(id)
            .is_some_and(|yaml| yaml.number <= number)
        {
            self.newer_yaml.remove(id);
            if !self.drafts.loops.contains_key(id) {
                // The saved YAML can use a label that this page renames.
                self.drafts.reload_loop(entity);
            }
        }
        self.stored_loops
            .insert(id.clone(), (StoredEntity::from(entity), flow));
        true
    }

    /// Stores the draft of a loop that a form save stored at `revision`, until a read has that
    /// revision. Returns `false` if one has it already, and stays as it is.
    pub(super) fn store_saved_loop(&mut self, id: &str, revision: u64) -> bool {
        let read = self.stored_loops.get(id);
        if read.is_some_and(|(read, _)| read.number >= revision) {
            return false;
        }
        if let Some(draft) = self.drafts.loops.get(id) {
            let mut entity = draft.stored.clone();
            entity.value = draft.value.clone();
            // The reply has no YAML.
            entity.text = String::new();
            entity.number = revision;
            self.saved_forms
                .insert(id.to_owned(), (entity, draft.flow.clone()));
        }
        true
    }

    /// Returns the loop that the page shows without its draft: what the last form save stored, or
    /// the last read once it has that revision. A saved form has no YAML.
    pub(in crate::ui::loops) fn current_loop(&self, id: &str) -> Option<&(StoredEntity, FlowLoop)> {
        let read = self.stored_loops.get(id)?;
        Some(self.saved_forms.get(id).unwrap_or(read))
    }

    /// Returns [`Self::current_loop`] of each loop.
    pub(in crate::ui::loops) fn current_loops(
        &self,
    ) -> impl Iterator<Item = &(StoredEntity, FlowLoop)> {
        self.stored_loops
            .keys()
            .filter_map(|id| self.current_loop(id))
    }

    /// Returns the stream of a loop of the configuration, with an unsaved change of the stream.
    pub(in crate::ui::loops) fn effective_stream(&self, view: &LoopFileView) -> Option<FlowStream> {
        match self.current_loop(&view.name) {
            Some((_, stored)) => {
                let flow = self.drafts.effective_loop(&view.name, stored);
                Some(flow.stream.clone())
            }
            None => FlowStream::from_wire(&view.stream),
        }
    }

    /// Returns whether the canvas has a node for `flow`. A loop stays on it while the editor of one of
    /// its rows is open there, even if its last label is removed. A quarantined loop has no node, also
    /// while the drawer or a draft keeps its last read.
    pub(in crate::ui::loops) fn canvas_has(
        &self,
        flow: &FlowLoop,
        config: Option<&ConfigurationView>,
    ) -> bool {
        let edited_here = self.canvas_editor_loop() == Some(flow.id.as_str());
        !is_quarantined(&flow.id, config) && (is_on_canvas(flow) || edited_here)
    }

    /// Returns the loop whose row has its label editor open on the canvas, not beside the drawer.
    fn canvas_editor_loop(&self) -> Option<&str> {
        let (id, _) = self.open_moment.as_ref()?;
        (!self.open_moment_from_drawer).then_some(id.as_str())
    }

    /// Closes the popovers whose place on the canvas `config` takes away: the label changes of a loop
    /// that is quarantined, and the form of a label that the canvas no longer has. Keeps the drafts,
    /// and an editor beside the drawer.
    pub(super) fn close_unanchored_popovers(&mut self, config: &ConfigurationView) {
        if let Some(id) = self.canvas_editor_loop()
            && is_quarantined(id, Some(config))
        {
            info!(loop_id = %id, "Closed the label changes: the loop is quarantined");
            self.open_moment = None;
            self.open_moment_anchor = None;
        }
        let form = self.open_label.as_ref();
        if let Some(name) = form.and_then(|form| form.original_name.as_deref())
            && let Some(project) = self.project.as_deref()
        {
            let labels = self.build_scene_data(project, Some(config)).labels;
            if labels.iter().all(|label| !same_label(&label.name, name)) {
                info!(label = %name, "Closed the label's form: the canvas no longer has the label");
                self.open_label = None;
                if matches!(self.selected, Some(Focus::Label(_))) {
                    self.selected = None;
                }
            }
        }
    }

    /// Like [`Self::canvas_has`], for a loop of the configuration. One that no read has is expected on
    /// the canvas if it runs on issues or pull requests.
    pub(in crate::ui::loops) fn canvas_shows(
        &self,
        view: &LoopFileView,
        config: Option<&ConfigurationView>,
    ) -> bool {
        match self.current_loop(&view.name) {
            Some((_, stored)) => {
                self.canvas_has(self.drafts.effective_loop(&view.name, stored), config)
            }
            None => FlowStream::from_wire(&view.stream).is_some_and(|on| on.is_item_stream()),
        }
    }

    /// Removes everything that the app knows about a loop, and its draft. Closes its drawer.
    pub(in crate::ui::loops) fn forget_loop(&mut self, id: &str) {
        self.stored_loops.remove(id);
        self.saved_forms.remove(id);
        self.newer_yaml.remove(id);
        self.unreadable.remove(id);
        self.deleted.remove(id);
        self.drafts.loops.remove(id);
        self.loop_problems.remove(id);
        self.check_errors.remove(id);
        self.save_errors.remove(&format!("loop:{id}"));
        if self.drawer_loop.as_deref() == Some(id) {
            self.close_drawer();
        }
    }
}
