use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use usine_rune_core::api::types::{ATTACHMENT_LIMIT, AttachmentUpload, MAX_ATTACHMENTS, Uploads};
use usine_rune_core::commands::AppCommand;

use super::AppState;

#[derive(Clone, Debug, Default)]
pub struct DraftFiles {
    pub files: Uploads,
    pub reading: Option<u64>,
    pub error: Option<String>,
}

impl DraftFiles {
    pub fn can_send(&self, text: &str) -> bool {
        self.reading.is_none() && (!self.files.is_empty() || !text.trim().is_empty())
    }

    fn append(&mut self, result: Result<Uploads, String>) {
        self.reading = None;
        self.error = result
            .and_then(|files| self.files.try_append(files).map_err(str::to_owned))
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
    pub fn can_post(&self, state: &AppState) -> bool {
        match self {
            Self::New => state.can_converse(state.default_new_conversation_scope().as_deref()),
            Self::Reply(id) => state.active_conversation.as_ref().is_some_and(|view| {
                view.conversation.id == *id && state.can_converse(view.conversation.project_scope())
            }),
            Self::Steer(id) => state
                .active_run
                .as_ref()
                .and_then(|run| run.detail.as_ref())
                .filter(|detail| detail.run.id == *id)
                .and_then(|detail| state.project_for_repository(&detail.run.repository))
                .is_some_and(|project| state.can_converse(Some(&project))),
        }
    }

    pub fn draft_mut<'a>(&self, state: &'a mut AppState) -> Option<&'a mut DraftFiles> {
        // A file dialog can outlive the permission that opened it.
        if !self.can_post(state) {
            return None;
        }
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
        } else if content.text().is_empty()
            && let Some(image) = content.image()
        {
            if let Some(draft) = self.draft_mut(state)
                && draft.reading.is_none()
            {
                draft.append(
                    Uploads::new(vec![AttachmentUpload {
                        name: "clipboard.png".into(),
                        media_type: "image/png".into(),
                        data: image.png().into(),
                    }])
                    .map_err(str::to_owned),
                );
            }
        } else {
            return false;
        }
        true
    }
}

impl AppState {
    pub(super) fn attachments_read(&mut self, request: u64, result: Result<Uploads, String>) {
        let ui = &mut self.conversation_ui;
        let mut drafts = std::iter::once(&mut ui.new_files).chain(ui.reply_files.values_mut());
        let draft = match drafts.find(|d| d.reading == Some(request)) {
            Some(draft) => Some(draft),
            None => {
                let mut drafts = self.drawers().map(|drawer| &mut drawer.steer_files);
                drafts.find(|d| d.reading == Some(request))
            }
        };
        if let Some(draft) = draft {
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
            self.decode_image(bytes, 248.0)
                .ok_or_else(|| "Image decoder unavailable".to_owned())
        });
        self.conversation_ui.previews.insert(id, preview);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use usine_rune_core::commands::BackendEvent;

    #[test]
    fn out_of_order_reads_keep_reply_and_run_drawer_files_in_their_own_drafts() {
        let (tx, mut commands) = tokio::sync::mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-supervisor"), Some(tx));
        crate::ui::scenes::detail::scene_conversations(&mut state);
        crate::ui::scenes::detail::scene_run_drawer(&mut state);
        while commands.try_recv().is_ok() {}

        let reply = Composer::Reply("conv-1".into());
        let steer = Composer::Steer("run-142".into());
        let mut read = |composer: &Composer, name: &str| {
            composer.read(&mut state, vec![PathBuf::from(name)]);
            let AppCommand::ReadAttachments { request, .. } = commands.try_recv().unwrap() else {
                panic!("expected a file read for {name}")
            };
            request
        };
        let first = read(&reply, "reply.txt");
        let second = read(&steer, "steer.txt");

        let mut tx = rune::Tx::at(0.0);
        for (request, name) in [(second, "steer.txt"), (first, "reply.txt")] {
            let result = Uploads::new(vec![AttachmentUpload {
                name: name.into(),
                media_type: "text/plain".into(),
                data: name.as_bytes().into(),
            }])
            .map_err(str::to_owned);
            state.apply_backend_event(BackendEvent::AttachmentsRead { request, result }, &mut tx);
        }

        for (composer, name) in [(reply, "reply.txt"), (steer, "steer.txt")] {
            let draft = composer.draft_mut(&mut state).unwrap();
            assert!(draft.can_send(""));
            assert_eq!(draft.files.len(), 1);
            assert_eq!(draft.files[0].name, name);
        }
    }
}
