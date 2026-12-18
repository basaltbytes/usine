use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use usine_rune_core::api::types::{
    ATTACHMENT_LIMIT, AttachmentUpload, MAX_ATTACHMENTS, validate_uploads,
};
use usine_rune_core::commands::AppCommand;

use super::AppState;

#[derive(Clone, Debug, Default)]
pub struct DraftFiles {
    pub files: Vec<AttachmentUpload>,
    pub reading: Option<u64>,
    pub error: Option<String>,
}

impl DraftFiles {
    pub fn can_send(&self, text: &str) -> bool {
        self.reading.is_none() && (!self.files.is_empty() || !text.trim().is_empty())
    }

    fn append(&mut self, result: Result<Vec<AttachmentUpload>, String>) {
        self.reading = None;
        self.error = result
            .and_then(|files| {
                let previous = self.files.len();
                self.files.extend(files);
                if let Err(message) = validate_uploads(&self.files) {
                    self.files.truncate(previous);
                    return Err(message.to_owned());
                }
                Ok(())
            })
            .err();
    }
}

#[derive(Clone)]
pub enum Composer {
    New,
    Reply(String),
    Steer(String),
}

impl Composer {
    pub fn draft_mut<'a>(&self, state: &'a mut AppState) -> Option<&'a mut DraftFiles> {
        let ui = &mut state.conversation_ui;
        match self {
            Self::New if ui.creating_pending.is_none() => Some(&mut ui.new_files),
            Self::Reply(id) if !ui.posting_pending.contains_key(id) => {
                Some(ui.reply_files.entry(id.clone()).or_default())
            }
            Self::Steer(id) => state
                .run_drawer
                .as_mut()
                .filter(|d| d.run_id == *id && !d.steer_sending)
                .map(|d| &mut d.steer_files),
            _ => None,
        }
    }

    pub fn read(&self, state: &mut AppState, paths: Vec<PathBuf>) {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let Some(draft) = self.draft_mut(state) else {
            return;
        };
        if draft.reading.is_some() || paths.is_empty() {
            return;
        }
        if draft.files.len() + paths.len() > MAX_ATTACHMENTS {
            draft.error = Some(ATTACHMENT_LIMIT.into());
            return;
        }
        let request = NEXT.fetch_add(1, Ordering::Relaxed);
        draft.reading = Some(request);
        draft.error = None;
        state.send(AppCommand::ReadAttachments { request, paths });
    }

    pub fn paste(
        &self,
        state: &mut AppState,
        content: &rune::ClipboardContent,
        _: &mut rune::Tx,
    ) -> bool {
        if !content.files().is_empty() {
            self.read(state, content.files().to_vec());
        } else if let Some(image) = content.image() {
            if let Some(draft) = self.draft_mut(state)
                && draft.reading.is_none()
            {
                draft.append(Ok(vec![AttachmentUpload {
                    name: "clipboard.png".into(),
                    media_type: "image/png".into(),
                    data: image.png().into(),
                }]));
            }
        } else {
            return false;
        }
        true
    }
}

impl AppState {
    pub(super) fn attachments_read(
        &mut self,
        request: u64,
        result: Result<Vec<AttachmentUpload>, String>,
    ) {
        let ui = &mut self.conversation_ui;
        let mut drafts = std::iter::once(&mut ui.new_files)
            .chain(ui.reply_files.values_mut())
            .chain(self.run_drawer.as_mut().map(|d| &mut d.steer_files));
        if let Some(draft) = drafts.find(|d| d.reading == Some(request)) {
            draft.append(result);
        }
    }

    pub(super) fn attachment_preview(
        &mut self,
        conversation_id: String,
        id: String,
        result: Result<Vec<u8>, String>,
    ) {
        if self
            .active_conversation
            .as_ref()
            .is_none_or(|c| c.conversation.id != conversation_id)
        {
            return;
        }
        let preview = result.and_then(|bytes| {
            self.avatar_cache
                .as_ref()
                .map(|cache| cache.load_scaled(bytes, 248.0, 2.0))
                .ok_or_else(|| "Image decoder unavailable".to_owned())
        });
        self.conversation_ui.previews.insert(id, preview);
    }
}
