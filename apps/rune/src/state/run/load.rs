//! How a read of a run changes what the app has of it: the whole run, new activity, or an earlier
//! part of its transcript.

use std::collections::{HashMap, HashSet};

use usine_rune_core::api::types::{EarlierTranscriptCursor, RunDetailView, TranscriptEventView};

use super::{MAX_TRANSCRIPT_EVENTS, OutlineSelection, RunState, is_visible_transcript_event};
use crate::state::{AppState, Route};

pub(in crate::state) enum RunRead {
    Full,
    /// The activity since the last read.
    Tail,
    /// Activity from before the part that the app has, of one attempt.
    Earlier {
        attempt: Option<String>,
    },
}

/// What a read leaves to do.
#[derive(PartialEq)]
enum Next {
    /// The first read: the reader goes back to its bookmark.
    Open,
    /// The reader waits for a part of the transcript.
    Restore,
    /// This number of new events can be unread.
    Count(usize),
}

fn latest_attempt(detail: &RunDetailView) -> Option<String> {
    detail.run.attempts.last().map(|attempt| attempt.id.clone())
}

fn last_sequence(events: &[TranscriptEventView]) -> Option<u64> {
    events.iter().map(|event| event.sequence).max()
}

/// The number of visible events of `new` that `old` doesn't have.
fn count_new(old: &RunDetailView, new: &RunDetailView) -> usize {
    let known: HashSet<(u64, &str)> = old
        .transcript
        .iter()
        .map(|event| (event.sequence, event.attempt_id.as_str()))
        .collect();
    let events = new.transcript.iter();
    events
        .filter(|event| {
            is_visible_transcript_event(event)
                && !known.contains(&(event.sequence, event.attempt_id.as_str()))
        })
        .count()
}

/// Puts two parts of a transcript in order. An event of both keeps the one of `first`.
fn merge(
    mut first: Vec<TranscriptEventView>,
    second: Vec<TranscriptEventView>,
) -> Vec<TranscriptEventView> {
    first.extend(second);
    first.sort_by(|a, b| (a.sequence, &a.attempt_id).cmp(&(b.sequence, &b.attempt_id)));
    first.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);
    first
}

fn cap_transcript(
    merged: &mut Vec<TranscriptEventView>,
    merged_earlier: &mut Vec<EarlierTranscriptCursor>,
) {
    // Cap automatic live-tail appends, but never slice active tail events when the
    // operator explicitly paginates earlier history (which would desync run_last_seq).
    let mut evicted_max_by_attempt: HashMap<String, u64> = HashMap::new();
    if merged.len() > MAX_TRANSCRIPT_EVENTS {
        let drop_count = merged.len() - MAX_TRANSCRIPT_EVENTS;
        for ev in merged.drain(..drop_count) {
            let slot = evicted_max_by_attempt
                .entry(ev.attempt_id)
                .or_insert(ev.sequence);
            *slot = (*slot).max(ev.sequence);
        }
    }

    // Record or advance earlier_transcript cursors for any attempts trimmed by
    // MAX_TRANSCRIPT_EVENTS so "Load earlier transcript" never disappears mid-run.
    for (aid, max_evicted) in evicted_max_by_attempt {
        let before = merged
            .iter()
            .filter(|ev| ev.attempt_id == aid)
            .map(|ev| ev.sequence)
            .min()
            .unwrap_or_else(|| max_evicted.saturating_add(1));
        if let Some(cursor) = merged_earlier.iter_mut().find(|c| c.attempt_id == aid) {
            cursor.before = before;
        } else {
            merged_earlier.push(EarlierTranscriptCursor {
                attempt_id: aid,
                before,
            });
        }
    }
}

impl RunState {
    fn follows_latest(&self, latest: Option<&str>) -> bool {
        self.following_latest_attempt
            && (!self.reader.restoring() || self.selected_attempt.as_deref() == latest)
    }

    pub(in crate::state) fn cap_transcript(&mut self) {
        if let Some(d) = self.detail.as_mut()
            && d.transcript.len() > MAX_TRANSCRIPT_EVENTS
        {
            cap_transcript(&mut d.transcript, &mut d.earlier_transcript);
            self.changed();
        }
    }

    fn changed(&mut self) {
        self.detail_revision = self.detail_revision.wrapping_add(1);
        self.cached_document.get_mut().take();
    }

    /// Goes back to the time before the first read, with the text and the choices of the operator.
    /// An action that is sent still gets its answer.
    pub(in crate::state) fn forget_read(&mut self) {
        self.close_popovers();
        self.detail = None;
        self.github_changes = None;
        self.github_changes_error = None;
        self.loading = true;
        self.changed();
    }

    /// Adds new activity to a run that isn't on screen. The reader counts it once the run is back.
    fn append_unseen(&mut self, mut detail: RunDetailView) {
        if let Some(previous) = self.detail.take() {
            detail.earlier_transcript = previous.earlier_transcript;
            detail.transcript = merge(detail.transcript, previous.transcript);
            self.detail = Some(detail);
            self.changed();
            self.cap_transcript();
        }
    }

    fn update(&mut self, detail: RunDetailView, read: RunRead) -> Next {
        let Some(shown) = self.detail.take() else {
            self.reload(detail);
            return Next::Open;
        };
        match read {
            RunRead::Full => {
                let added = count_new(&shown, &detail);
                if !self.at_bottom {
                    self.unread_count = self.unread_count.saturating_add(added);
                }
                self.reload(detail);
                if self.reader.restoring() {
                    Next::Restore
                } else {
                    Next::Count(added)
                }
            }
            RunRead::Tail => {
                let added = count_new(&shown, &detail);
                self.append(shown, detail, added);
                Next::Count(added)
            }
            RunRead::Earlier { attempt } => {
                self.prepend(shown, detail, attempt.as_deref());
                if attempt.is_some_and(|attempt| self.reader.waiting_for(&attempt)) {
                    Next::Restore
                } else {
                    Next::Count(0)
                }
            }
        }
    }

    fn reload(&mut self, detail: RunDetailView) {
        let latest = latest_attempt(&detail);
        let last = last_sequence(&detail.transcript);
        if self.at_bottom {
            self.unread_count = 0;
            self.unread_through = None;
            self.read_through = last.or(self.read_through);
        } else {
            self.read_through = self.read_through.or(last);
            if last > self.read_through {
                self.unread_through = last;
            }
        }
        let following = self.follows_latest(latest.as_deref());
        let selected = self
            .selected_attempt
            .take()
            .filter(|id| detail.run.attempts.iter().any(|a| a.id == *id));
        let moves = following && latest.is_some() && selected != latest;
        self.following_latest_attempt = following;
        self.selected_attempt = if following {
            latest.or(selected)
        } else {
            selected.or(latest)
        };
        if moves {
            self.show_selected_attempt();
        }
        self.preview = None;
        self.show_detail(detail);
    }

    /// Adds the activity of `detail`, `added` events of which are new.
    fn append(&mut self, shown: RunDetailView, detail: RunDetailView, added: usize) {
        let latest = latest_attempt(&detail);
        let before = last_sequence(&shown.transcript);
        let within_cap = shown.transcript.len() <= MAX_TRANSCRIPT_EVENTS;
        let mut transcript = merge(shown.transcript, detail.transcript);
        // A tail has no cursors of its own.
        let mut earlier_transcript = shown.earlier_transcript;
        // Keep explicitly loaded history in place through a concurrent tail refresh.
        if !self.reader.restoring() && (self.at_bottom || within_cap) {
            cap_transcript(&mut transcript, &mut earlier_transcript);
        }
        let last = last_sequence(&transcript);
        if added > 0 {
            if self.at_bottom {
                self.unread_count = 0;
                self.unread_through = None;
                self.read_through = last;
            } else {
                self.unread_count = self.unread_count.saturating_add(added);
                if last > before {
                    self.unread_through = last;
                }
            }
        }
        self.following_latest_attempt = self.follows_latest(latest.as_deref());
        if self.following_latest_attempt && latest.is_some() && self.selected_attempt != latest {
            self.selected_attempt = latest;
            self.show_selected_attempt();
        }
        self.show_detail(RunDetailView {
            transcript,
            earlier_transcript,
            ..detail
        });
    }

    /// Adds history. It never takes the state of the run back to an older one.
    fn prepend(&mut self, mut shown: RunDetailView, detail: RunDetailView, attempt: Option<&str>) {
        shown.transcript = merge(detail.transcript, shown.transcript);
        match attempt {
            Some(attempt) => {
                shown.earlier_transcript.retain(|c| c.attempt_id != attempt);
                let cursors = detail.earlier_transcript.into_iter();
                shown
                    .earlier_transcript
                    .extend(cursors.filter(|c| c.attempt_id == attempt).take(1));
            }
            None => shown.earlier_transcript = detail.earlier_transcript,
        }
        self.show_detail(shown);
    }

    /// Goes to the end of an attempt that started. The task or the event on screen stays.
    fn show_selected_attempt(&mut self) {
        self.selection
            .take_if(|shown| !matches!(shown, OutlineSelection::Task | OutlineSelection::Event));
        self.at_bottom = true;
        self.unread_count = 0;
    }

    fn show_detail(&mut self, detail: RunDetailView) {
        if self.selected_attempt.is_none() {
            self.selected_attempt = latest_attempt(&detail);
        }
        if self.selection.is_none() {
            let attempt = self.selected_attempt.clone();
            self.selection = attempt.map(|attempt_id| OutlineSelection::Attempt {
                attempt_id,
                anchor: None,
            });
        }
        self.detail = Some(detail);
        self.loading = false;
        self.changed();
    }
}

impl AppState {
    /// Updates the run on screen, or the one that is kept for its return. Only a run on screen
    /// changes the page or the drawer.
    pub(in crate::state) fn on_run_read(&mut self, detail: RunDetailView, read: RunRead) {
        let id = detail.run.id.clone();
        let on_page = matches!(&self.route, Route::RunDetail { run_id, .. } if *run_id == id);
        let in_drawer = self.run_drawer.as_ref().is_some_and(|d| d.run_id == id);
        if on_page || in_drawer {
            self.active_run.take_if(|run| run.id != id);
            let run = self
                .active_run
                .get_or_insert_with(|| RunState::loading(id.as_str()));
            let next = run.update(detail, read);
            self.follow_up(&id, next);
            self.rebuild_active_run_document_cache();
        } else if let Some(run) = self.kept_run_mut(&id) {
            if matches!(read, RunRead::Tail) {
                run.append_unseen(detail);
                return;
            }
            let next = run.update(detail, read);
            run.cap_transcript();
            // A first read waits for the page, which goes to the bookmark when it returns.
            if next != Next::Open {
                self.follow_up(&id, next);
            }
        } else if matches!(read, RunRead::Full) {
            self.keep_run(RunState::from_detail(detail));
        }
    }

    fn follow_up(&mut self, id: &str, next: Next) {
        match next {
            Next::Open => self.restore_reader(),
            Next::Restore => self.resume_restore(id),
            Next::Count(added) => {
                if added > 0
                    && let Some(drawer) = self.run_drawer.as_mut()
                    && drawer.run_id == id
                {
                    if drawer.at_bottom {
                        drawer.unread_count = 0;
                    } else {
                        drawer.unread_count = drawer.unread_count.saturating_add(added);
                    }
                }
            }
        }
    }
}
