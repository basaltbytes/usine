//! Reading progress shared by the run page and the transcript drawer.

use rune::Live;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::{ReaderBookmark, ReadingAnchor};

use super::run::is_visible_transcript_event;
use super::{AppState, DisclosureState, OutlineSelection, RunState};

#[derive(Clone, Debug)]
pub struct Reader {
    pub viewport: Live<[f32; 4]>,
    pub row: Live<[f32; 4]>,
    pub first: Option<(String, u64)>,
    pub pending: Option<ReadingAnchor>,
    requested_before: Option<u64>,
}

impl Default for Reader {
    fn default() -> Self {
        Self {
            viewport: Live::new([0.; 4]),
            row: Live::new([0.; 4]),
            first: None,
            pending: None,
            requested_before: None,
        }
    }
}

impl Reader {
    pub fn cancel_restore(&mut self) {
        self.pending = None;
        self.requested_before = None;
    }

    pub fn ready(&self) -> Option<&ReadingAnchor> {
        self.pending
            .as_ref()
            .filter(|_| self.requested_before.is_none())
    }

    pub fn anchor(&self) -> Option<ReadingAnchor> {
        self.pending.clone().or_else(|| {
            let (attempt_id, sequence) = self.first.clone()?;
            Some(ReadingAnchor {
                sequence,
                attempt_id,
                offset: self.row.get()[1] - self.viewport.get()[1],
            })
        })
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
        self.reader.pending = Some(anchor);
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
        // The first layout and the end of an older attempt don't acknowledge later updates.
        if run.reader.pending.is_some()
            || (bottom
                && run.unread_count > 0
                && (run.reader.first.is_none()
                    || (self.run_drawer.is_none() && !run.following_latest_attempt)))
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
            run.resume_in_workspace(anchor.clone());
        }
        run.at_bottom = false;
        self.restore_earlier_page();
    }

    pub(super) fn earlier_page_failed(&mut self, id: &str, attempt: &str, before: u64) {
        if let Some(run) = &mut self.active_run
            && run.detail.as_ref().is_some_and(|d| d.run.id == id)
            && run
                .reader
                .pending
                .as_ref()
                .is_some_and(|a| a.attempt_id == attempt)
            && run.reader.requested_before == Some(before)
        {
            run.reader.requested_before = None;
        }
    }

    pub(super) fn restore_earlier_page(&mut self) {
        let Some(run) = &mut self.active_run else {
            return;
        };
        run.count_unread();
        if let Some(drawer) = &mut self.run_drawer {
            drawer.at_bottom = run.at_bottom;
            drawer.unread_count = run.unread_count;
        }
        let Some(detail) = &run.detail else { return };
        let Some(anchor) = &run.reader.pending else {
            return;
        };
        if let Some(cursor) = detail
            .earlier_transcript
            .iter()
            .find(|c| c.attempt_id == anchor.attempt_id && c.before > anchor.sequence)
            && !detail
                .transcript
                .iter()
                .any(|e| e.sequence == anchor.sequence && e.attempt_id == anchor.attempt_id)
            && run
                .reader
                .requested_before
                .is_none_or(|last| cursor.before < last)
        {
            run.reader.requested_before = Some(cursor.before);
            let request = AppCommand::LoadEarlierTranscript {
                run_id: detail.run.id.clone(),
                attempt_id: cursor.attempt_id.clone(),
                before: cursor.before,
            };
            self.send(request);
        } else {
            run.reader.requested_before = None;
        }
    }
}
