//! The text in the **YAML** tab of the loop drawer, and the revision that it started from.

use std::collections::BTreeMap;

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

/// A save of the YAML that the server hasn't answered yet.
#[derive(Debug)]
struct SentYaml {
    text: String,
    /// The text of each revision that was read since. The server can store the text that was sent
    /// formatted, and its reply has only the number of the revision.
    reads: BTreeMap<u64, String>,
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
    sent: Option<SentYaml>,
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
        let sent = self.sent.as_ref();
        self.edit.text != self.base.text || sent.is_some_and(|sent| sent.text != self.edit.text)
    }

    /// Returns whether the text is the one that the editor was loaded with.
    pub(super) fn is_as_loaded(&self) -> bool {
        self.edit.text == self.loaded
    }

    /// Moves text without an edit to `latest`. The cursor and the undo history stay when the text
    /// is the same. An edit stays, and so does its revision.
    fn follow(&mut self, latest: YamlRevision) {
        if let Some(sent) = &mut self.sent {
            sent.reads.insert(latest.number, latest.text.clone());
        }
        if self.sent.is_some() || self.is_edited() {
            // After a save that no read had yet, the base has the text that was sent.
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

    /// Takes the running save, which the server stored as revision `number`, as the new base.
    fn acknowledge(&mut self, number: u64) {
        let Some(SentYaml { text, mut reads }) = self.sent.take() else {
            return;
        };
        let stored = YamlRevision {
            number,
            text: reads.remove(&number).unwrap_or_else(|| text.clone()),
        };
        if self.edit.text != text {
            self.base = stored;
        } else if stored.text == text {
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
        self.saving.is_none()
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

    /// Marks the YAML as being saved, and returns the request ID, what the YAML is an edit of, and its
    /// text.
    pub(in crate::ui::loops) fn start_yaml_save(&mut self) -> (u64, YamlRevision, String) {
        let text = self.yaml.edit.text.clone();
        self.yaml.sent = Some(SentYaml {
            text: text.clone(),
            reads: BTreeMap::new(),
        });
        (self.start_save(), self.yaml.base.clone(), text)
    }

    /// Takes in a save of the drawer's YAML. A draft of the loop's form stays.
    pub fn handle_loop_text_saved(
        &mut self,
        request_id: u64,
        project: &str,
        name: &str,
        revision: u64,
        text: String,
    ) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        if self.end_save(request_id) {
            self.clear_problems(name);
            if self.drawer_loop.as_deref() == Some(name) {
                self.yaml.acknowledge(revision);
            }
        }
        self.store_saved_yaml(name, revision, text);
    }

    /// Takes in a save of the editor that has the loop's source instead of the canvas.
    pub fn handle_loop_source_saved(
        &mut self,
        project: &str,
        name: &str,
        revision: u64,
        text: String,
    ) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        self.clear_problems(name);
        self.store_saved_yaml(name, revision, text);
    }

    /// Keeps the YAML that a save stored at `revision`, until a read has that revision.
    fn store_saved_yaml(&mut self, name: &str, revision: u64, text: String) {
        self.head_number = self.head_number.max(revision);
        let known = self.latest_yaml(name);
        if known.is_none_or(|known| known.number < revision) {
            self.unreadable.remove(name);
            let saved = YamlRevision {
                number: revision,
                text,
            };
            self.newer_yaml.insert(name.to_owned(), saved);
        }
        if self.drawer_loop.as_deref() == Some(name) {
            self.follow_yaml();
        }
    }

    fn clear_problems(&mut self, name: &str) {
        self.save_errors.remove(&format!("loop:{name}"));
        self.loop_problems.remove(name);
        self.check_errors.remove(name);
    }

    /// Takes in a save of the loop's YAML that the server refused or that didn't reach it.
    pub fn handle_loop_text_save_failed(
        &mut self,
        request_id: u64,
        project: &str,
        name: &str,
        failure: EntitySaveFailure,
    ) {
        if self.project.as_deref() != Some(project) || !self.end_save(request_id) {
            return;
        }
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
