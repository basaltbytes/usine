//! Reading progress shared by the run page and the transcript drawer.

use rune::Live;
use usine_rune_core::api::types::RunDetailView;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::{ReaderBookmark, ReadingAnchor};

use super::run::is_visible_transcript_event;
use super::{AppState, DisclosureState, OutlineSelection, RunState};

#[derive(Clone, Debug)]
enum Restore {
    Idle,
    Paging { anchor: ReadingAnchor, before: u64 },
    Ready(ReadingAnchor),
}

#[derive(Clone, Debug)]
pub struct Reader {
    pub viewport: Live<[f32; 4]>,
    pub row: Live<[f32; 4]>,
    pub first: Option<(String, u64)>,
    /// Whether the first layout of the transcript has reported whether it is at the bottom.
    placed: bool,
    restore: Restore,
}

impl Default for Reader {
    fn default() -> Self {
        Self {
            viewport: Live::new([0.; 4]),
            row: Live::new([0.; 4]),
            first: None,
            placed: false,
            restore: Restore::Idle,
        }
    }
}

impl Reader {
    pub(super) fn restoring(&self) -> bool {
        !matches!(self.restore, Restore::Idle)
    }

    pub fn cancel_restore(&mut self) {
        self.restore = Restore::Idle;
    }

    pub fn seek_target(&self) -> Option<&ReadingAnchor> {
        match &self.restore {
            Restore::Ready(anchor) => Some(anchor),
            _ => None,
        }
    }

    fn resume(&mut self, anchor: ReadingAnchor) {
        if !self.waiting_for(&anchor.attempt_id) {
            self.restore = Restore::Ready(anchor);
        }
    }

    pub fn pause_transcript(&mut self) {
        if let Some(anchor) = self.anchor() {
            self.resume(anchor);
        }
    }

    pub fn anchor(&self) -> Option<ReadingAnchor> {
        match &self.restore {
            Restore::Paging { anchor, .. } | Restore::Ready(anchor) => Some(anchor.clone()),
            Restore::Idle => {
                let (attempt_id, sequence) = self.first.clone()?;
                Some(ReadingAnchor {
                    sequence,
                    attempt_id,
                    offset: self.row.get()[1] - self.viewport.get()[1],
                })
            }
        }
    }

    pub(super) fn waiting_for(&self, attempt: &str) -> bool {
        matches!(&self.restore, Restore::Paging { anchor, .. } if anchor.attempt_id == attempt)
    }

    pub(super) fn interrupt_paging(&mut self) {
        if let Restore::Paging { anchor, .. } = &self.restore {
            self.restore = Restore::Ready(anchor.clone());
        }
    }

    pub(super) fn page_failed(&mut self, attempt: &str, before: u64) {
        if let Restore::Paging {
            anchor,
            before: requested,
        } = &self.restore
            && anchor.attempt_id == attempt
            && *requested == before
        {
            self.interrupt_paging();
        }
    }

    fn advance(&mut self, detail: &RunDetailView) -> Option<AppCommand> {
        let (anchor, previous) = match &self.restore {
            Restore::Idle => return None,
            Restore::Ready(anchor) => (anchor, None),
            Restore::Paging { anchor, before } => (anchor, Some(*before)),
        };
        let cursor = detail
            .earlier_transcript
            .iter()
            .find(|c| c.attempt_id == anchor.attempt_id);
        if let Some(cursor) = cursor
            && cursor.before > anchor.sequence
            && previous.is_none_or(|last| cursor.before < last)
            && !detail
                .transcript
                .iter()
                .any(|e| e.sequence == anchor.sequence && e.attempt_id == anchor.attempt_id)
        {
            self.restore = Restore::Paging {
                anchor: anchor.clone(),
                before: cursor.before,
            };
            Some(AppCommand::LoadEarlierTranscript {
                run_id: detail.run.id.clone(),
                attempt_id: cursor.attempt_id.clone(),
                before: cursor.before,
            })
        } else {
            self.interrupt_paging();
            None
        }
    }
}

impl RunState {
    fn count_unread(&mut self) {
        let Some(detail) = &self.detail else { return };
        let unread = detail.transcript.iter().filter(|event| {
            self.read_through.is_none_or(|read| event.sequence > read)
                && is_visible_transcript_event(event)
        });
        self.unread_count = 0;
        self.unread_through = None;
        for event in unread {
            self.unread_count += 1;
            self.unread_through = Some(event.sequence);
        }
    }

    pub(super) fn resume_in_workspace(&mut self, anchor: ReadingAnchor) {
        self.following_latest_attempt = self
            .detail
            .as_ref()
            .and_then(|d| d.run.attempts.last())
            .is_some_and(|a| a.id == anchor.attempt_id);
        self.selected_attempt = Some(anchor.attempt_id.clone());
        self.selection = Some(OutlineSelection::Attempt {
            attempt_id: anchor.attempt_id.clone(),
            anchor: None,
        });
        self.reader.resume(anchor);
    }

    pub fn mark_read(&mut self) {
        self.at_bottom = true;
        self.unread_count = 0;
        self.unread_through = None;
        if let Some(max) = self
            .detail
            .as_ref()
            .and_then(|d| d.transcript.iter().map(|event| event.sequence).max())
        {
            self.read_through = Some(max);
        }
    }
}

impl AppState {
    pub fn transcript_bottom(&mut self, bottom: bool) -> bool {
        let Some(run) = &mut self.active_run else {
            return false;
        };
        let first_layout = !std::mem::replace(&mut run.reader.placed, true);
        // The first layout and the end of an older attempt don't acknowledge later updates.
        if run.reader.restoring()
            || (bottom
                && run.unread_count > 0
                && (first_layout || (self.run_drawer.is_none() && !run.following_latest_attempt)))
        {
            return false;
        }
        let mut changed = run.at_bottom != bottom;
        run.at_bottom = bottom;
        if bottom {
            run.mark_read();
        }
        if let Some(drawer) = &mut self.run_drawer {
            changed |= drawer.at_bottom != bottom;
            drawer.at_bottom = bottom;
            if bottom {
                drawer.unread_count = 0;
            }
        }
        changed
    }

    pub fn remember_run(&mut self) {
        let Some(run) = &self.active_run else { return };
        let Some(detail) = &run.detail else { return };
        let anchor = run.reader.anchor();
        if anchor.is_none() && run.disclosures.is_empty() && run.reader.viewport.get()[3] == 0. {
            return;
        }
        let bookmark = ReaderBookmark {
            anchor,
            disclosures: run
                .disclosures
                .iter()
                .filter(|(_, state)| **state != DisclosureState::Closed)
                .map(|(key, state)| (key.clone(), *state))
                .collect(),
            read_through: run.read_through,
        };
        self.reader_memory
            .remember(detail.run.id.clone(), bookmark, rune::time::system_now());
        self.send(AppCommand::SaveReaderMemory(self.reader_memory.clone()));
    }

    pub(super) fn restore_reader(&mut self) {
        let Some(run) = &mut self.active_run else {
            return;
        };
        let Some(detail) = &run.detail else { return };
        let id = detail.run.id.clone();
        let Some(saved) = self
            .reader_memory
            .get(&detail.run.id, rune::time::system_now())
        else {
            return;
        };
        run.disclosures.clone_from(&saved.disclosures);
        run.read_through = saved.read_through;
        run.reader = Reader::default();
        if let Some(anchor) = &saved.anchor
            && detail
                .run
                .attempts
                .iter()
                .any(|a| a.id == anchor.attempt_id)
        {
            // The document or the session that the operator chose in the outline stays.
            let chose = matches!(
                run.selection,
                Some(
                    OutlineSelection::Task
                        | OutlineSelection::Event
                        | OutlineSelection::Session { .. }
                )
            );
            if chose {
                run.reader.resume(anchor.clone());
            } else {
                run.resume_in_workspace(anchor.clone());
            }
        }
        run.at_bottom = false;
        self.resume_restore(&id);
    }

    /// Goes on to the bookmark of the run `id`, on screen or kept.
    pub(super) fn resume_restore(&mut self, id: &str) {
        let Some(run) = self.run_for_update(id) else {
            return;
        };
        run.count_unread();
        let (at_bottom, unread_count) = (run.at_bottom, run.unread_count);
        let detail = run.detail.as_ref();
        let request = detail.and_then(|detail| run.reader.advance(detail));
        if let Some(drawer) = &mut self.run_drawer
            && drawer.run_id == id
        {
            drawer.at_bottom = at_bottom;
            drawer.unread_count = unread_count;
        }
        if let Some(request) = request
            && !self
                .cmd_tx
                .as_ref()
                .is_some_and(|tx| tx.send(request).is_ok())
        {
            tracing::warn!(run_id = %id, "Cannot request earlier transcript while disconnected");
            if let Some(run) = self.run_for_update(id) {
                run.reader.interrupt_paging();
            }
        }
    }
}
