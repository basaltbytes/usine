//! What the operator types on the page of the temporary tab, or sets there, makes the tab a normal
//! one. A filter doesn't count, and neither does an action that is done at once.

use std::collections::BTreeSet;
use std::hash::{DefaultHasher, Hash, Hasher};

use super::TabId;
use crate::state::{AppState, Route, TabKey};

/// A page, and the text and the settings on it that the operator hasn't sent or saved.
pub(super) struct PageEdits {
    tab: TabId,
    page: Route,
    /// The conversation on the page. The route doesn't tell it.
    conversation: Option<String>,
    edits: u64,
}

impl PageEdits {
    fn is_of_same_page(&self, other: &Self) -> bool {
        self.tab == other.tab && self.page == other.page && self.conversation == other.conversation
    }
}

impl AppState {
    /// Makes the temporary tab a normal one if the operator changed something on its page since the
    /// last call. Returns whether it did.
    pub(super) fn keep_edited_tab(&mut self) -> bool {
        let tab = self.workspace.selected();
        if self.workspace.temporary() != Some(tab) {
            self.workspace.edits = None;
            return false;
        }
        let now = PageEdits {
            tab,
            page: self.route.clone(),
            conversation: self.page_conversation().map(str::to_owned),
            edits: self.edits_on_page(),
        };
        let edited = self
            .workspace
            .edits
            .as_ref()
            .is_some_and(|before| before.is_of_same_page(&now) && before.edits != now.edits);
        self.workspace.edits = Some(now);
        edited && self.workspace.keep(tab)
    }

    /// Makes the tab on screen a normal one, after the operator changed a setting on its page.
    pub(in crate::state) fn keep_tab_on_screen(&mut self) {
        self.workspace.keep(self.workspace.selected());
    }

    /// A hash of the text and the settings on the page on screen that aren't sent or saved.
    fn edits_on_page(&self) -> u64 {
        let mut edits = DefaultHasher::new();
        match self.route.tab_key() {
            TabKey::Overview | TabKey::Tasks(_) => {}
            TabKey::Board(_) => {
                if let Some(issue) = &self.board_ui.issue {
                    (&issue.title.text, &issue.body.text).hash(&mut edits);
                }
            }
            TabKey::Task(..) => {
                if let Some(task) = &self.active_task {
                    let form = task.step_editing.as_ref().map(|(_, form)| form);
                    form.and_then(|form| form.unsent_text()).hash(&mut edits);
                    let boxes = self.diff_comments.typed_boxes(&task.key);
                    boxes.collect::<BTreeSet<_>>().hash(&mut edits);
                }
            }
            TabKey::Run(_) => {
                if let Some(run) = &self.active_run {
                    let form = run.editing.as_ref();
                    form.and_then(|form| form.unsent_text()).hash(&mut edits);
                    run.composer_input.text.hash(&mut edits);
                }
            }
            TabKey::Loops => {
                let loops = &self.loops_ui;
                (loops.source.dirty, loops.has_unsaved_changes()).hash(&mut edits);
            }
            TabKey::Conversations => {
                let drafts = &self.conversation_ui;
                let (text, files) = match self.page_conversation() {
                    Some(id) => (&self.composer_input, drafts.reply_files.get(id)),
                    None => (&self.new_conversation_input, Some(&drafts.new_files)),
                };
                text.text.hash(&mut edits);
                let files = files.into_iter().flat_map(|draft| draft.files.iter());
                files.for_each(|file| file.name.hash(&mut edits));
            }
            TabKey::AppSettings => {
                let computers = &self.computers;
                computers.name_input.text.hash(&mut edits);
                let paths = computers.path_inputs.values();
                paths.for_each(|path| path.text.hash(&mut edits));
            }
            TabKey::Settings => {
                let (editor, tokens) = (&self.entity_editor, &self.tokens_ui);
                editor.is_unsaved().hash(&mut edits);
                let fields = [
                    &editor.create_name_input,
                    &self.members_ui.add_login,
                    &self.provider_code_input,
                    &tokens.create_name,
                    &tokens.create_operations,
                    &tokens.create_expires,
                    &tokens.edit_operations,
                ];
                fields.map(|field| &field.text).hash(&mut edits);
                let keys = self.api_key_inputs.values().map(|key| key.text.as_str());
                let typed = keys.filter(|key| !key.is_empty());
                typed.collect::<BTreeSet<_>>().hash(&mut edits);
            }
        }
        edits.finish()
    }
}
