//! The text in the **YAML** tab of the loop drawer, and the revision that it started from.

use rune::TextEdit;
use tracing::info;
use usine_rune_core::flow::EntitySaveFailure;

use super::LoopsUiState;

/// A loop's YAML at one revision.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(in crate::ui::loops) struct YamlRevision {
    pub number: u64,
    pub text: String,
}

/// The YAML editor of the loop in the drawer.
#[derive(Debug, Default)]
pub struct YamlEditor {
    pub edit: TextEdit,
    /// What the text is an edit of. Only a load and the editor's own save change it.
    base: YamlRevision,
    /// The text that `edit` was loaded with. It differs from the base after a save during which the
    /// member went on typing.
    loaded: String,
    /// The text of the save that the server hasn't answered yet.
    sent: Option<String>,
}

impl YamlEditor {
    /// Starts editing `revision`, without an edit.
    fn load(&mut self, revision: YamlRevision) {
        self.edit = TextEdit::new(revision.text.clone());
        self.loaded.clone_from(&revision.text);
        self.base = revision;
        self.sent = None;
    }

    /// Returns whether the text differs from its base, or from what a running save makes its base.
    pub(super) fn is_edited(&self) -> bool {
        self.edit.text != self.base.text || self.sent.as_ref().is_some_and(|s| *s != self.edit.text)
    }

    /// Returns whether the text is the one that the editor was loaded with.
    pub(super) fn is_as_loaded(&self) -> bool {
        self.edit.text == self.loaded
    }

    /// Moves text without an edit to `latest`. The cursor and the undo history stay when the text
    /// is the same. An edit stays, and so does its revision.
    fn follow(&mut self, latest: YamlRevision) {
        if self.sent.is_some() || self.is_edited() {
            // The reply to a save has the text that was sent. The server can store it formatted.
            if latest.number == self.base.number {
                self.base.text = latest.text;
            }
            return;
        }
        if latest.number < self.base.number {
            return;
        }
        if latest.text == self.base.text {
            self.base.number = latest.number;
        } else {
            self.load(latest);
        }
    }

    /// Takes `stored`, what the server made of the text `sent`, as the new base.
    fn acknowledge(&mut self, sent: &str, stored: YamlRevision) {
        if self.sent.take().is_none() {
            return;
        }
        if self.edit.text != sent {
            self.base = stored;
        } else if stored.text == sent {
            self.loaded.clone_from(&stored.text);
            self.base = stored;
        } else {
            self.load(stored);
        }
    }
}

impl LoopsUiState {
    /// Returns the newest YAML of the loop that the app knows.
    fn latest_yaml(&self, id: &str) -> Option<YamlRevision> {
        let read = self.stored_loops.get(id).map(|(stored, _)| stored);
        match self.newer_yaml.get(id) {
            Some(newer) if read.is_none_or(|read| read.number < newer.number) => {
                Some(newer.clone())
            }
            _ => read.map(|read| YamlRevision {
                number: read.number,
                text: read.text.clone(),
            }),
        }
    }

    /// Returns the current YAML of the drawer's loop.
    pub(super) fn drawer_yaml(&self) -> Option<YamlRevision> {
        self.latest_yaml(self.drawer_loop.as_deref()?)
    }

    /// Returns whether the YAML editor holds an edit that closing the drawer would discard, also
    /// while the form shows.
    pub fn is_yaml_dirty(&self) -> bool {
        self.drawer_loop.is_some() && self.yaml.is_edited() && !self.shows_viewed_yaml()
    }

    /// Returns the revision that the unsaved YAML is an edit of.
    pub(in crate::ui::loops) fn yaml_edit_revision(&self) -> Option<u64> {
        self.is_yaml_dirty().then_some(self.yaml.base.number)
    }

    /// Returns whether the YAML has an edit that the server can take now.
    pub(in crate::ui::loops) fn can_save_yaml(&self) -> bool {
        !self.saving
            && self.is_yaml_dirty()
            && self
                .drawer_loop
                .as_ref()
                .is_some_and(|id| !self.deleted.contains(id))
    }

    /// Replaces the text of the YAML editor with the loop's current YAML.
    pub(in crate::ui::loops) fn reload_yaml(&mut self) {
        self.yaml.load(self.drawer_yaml().unwrap_or_default());
    }

    /// Moves YAML without an edit to the loop's current revision.
    pub(super) fn follow_yaml(&mut self) {
        if let Some(latest) = self.drawer_yaml() {
            self.yaml.follow(latest);
        }
    }

    /// Marks the YAML as being saved, and returns what it is an edit of and its text.
    pub(in crate::ui::loops) fn start_yaml_save(&mut self) -> (YamlRevision, String) {
        let text = self.yaml.edit.text.clone();
        self.yaml.sent = Some(text.clone());
        self.saving = true;
        self.save_summary = None;
        (self.yaml.base.clone(), text)
    }

    /// Makes **Save** available again after the reply to a save of the YAML of `name`. While the
    /// editor waits for its own save, the reply for another loop is from an earlier visit.
    fn end_yaml_save(&mut self, name: &str) {
        if self.yaml.sent.is_none() || self.drawer_loop.as_deref() == Some(name) {
            self.saving = false;
        }
    }

    /// Takes in a save of the loop's YAML. A draft of its form stays.
    pub fn handle_loop_text_saved(
        &mut self,
        project: &str,
        name: String,
        revision: u64,
        text: String,
    ) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        self.end_yaml_save(&name);
        self.head_number = self.head_number.max(revision);
        self.save_errors.remove(&format!("loop:{name}"));
        self.loop_problems.remove(&name);
        self.check_errors.remove(&name);
        let known = self.latest_yaml(&name);
        let stored = match &known {
            // The server can format the text that it stores.
            Some(known) if known.number == revision => known.clone(),
            _ => YamlRevision {
                number: revision,
                text: text.clone(),
            },
        };
        if known.is_none_or(|known| known.number < revision) {
            self.unreadable.remove(&name);
            self.newer_yaml.insert(name.clone(), stored.clone());
        }
        if self.drawer_loop.as_ref() == Some(&name) {
            self.yaml.acknowledge(&text, stored);
            self.follow_yaml();
        }
    }

    /// Takes in a save of the loop's YAML that the server refused or that didn't reach it.
    pub fn handle_loop_text_save_failed(
        &mut self,
        project: &str,
        name: &str,
        failure: EntitySaveFailure,
    ) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        self.end_yaml_save(name);
        if self.drawer_loop.as_deref() != Some(name) || self.yaml.sent.take().is_none() {
            info!(loop_id = %name, "The YAML that wasn't saved is closed");
            return;
        }
        self.follow_yaml();
        if self.is_yaml_dirty() {
            self.note_save_failure(&format!("loop:{name}"), failure);
        }
    }
}
