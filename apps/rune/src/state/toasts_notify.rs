//! Toast stack lifecycle, interaction pause tracking, and `rune-notify` attention notifications.

use std::collections::HashSet;

use rune::Tx;
use rune_kit::toast_stack::{ToastEntry, VISIBLE};
use rune_kit::{ToastEvent, ToastTimer};
use usine_rune_core::api::types::NeedView;

use super::{AppState, Route};
use crate::slots::Tone;

const MAX_STORED_TOASTS: usize = 8;
pub(super) const MAX_NOTIFIED_ATTENTION_IDS: usize = 512;
const MAX_NOTIFICATION_BATCH: usize = 3;

/// Default auto-dismiss duration for informational and success toasts (seconds).
pub const TOAST_INFO_SECS: f64 = 5.0;
/// Default auto-dismiss duration for error toasts (seconds).
pub const TOAST_ERROR_SECS: f64 = 8.0;

/// Payload stored inside each [`rune_kit::ToastStack`] entry.
#[derive(Clone, Debug, PartialEq)]
pub struct ToastPayload {
    pub title: String,
    pub tone: Tone,
    pub duration_secs: f64,
    pub(crate) clock_anchored: bool,
    /// Whether a script of the user wrote it, and not the app.
    pub(crate) from_script: bool,
}

impl ToastPayload {
    fn new(title: String, tone: Tone) -> Self {
        Self {
            title,
            tone,
            duration_secs: if tone == Tone::Bad {
                TOAST_ERROR_SECS
            } else {
                TOAST_INFO_SECS
            },
            clock_anchored: false,
            from_script: false,
        }
    }

    pub fn is_error(&self) -> bool {
        self.tone == Tone::Bad
    }
}

fn outcome(is_error: bool) -> Tone {
    if is_error { Tone::Bad } else { Tone::Good }
}

impl AppState {
    pub fn push_toast(&mut self, title: impl Into<String>, is_error: bool) {
        let now = self.last_clock;
        self.push_toast_inner(ToastPayload::new(title.into(), outcome(is_error)), now);
    }

    pub fn push_toast_tx(&mut self, title: impl Into<String>, is_error: bool, tx: &mut Tx) {
        self.push_payload_tx(ToastPayload::new(title.into(), outcome(is_error)), tx);
    }

    /// Shows what a script says. The app's own toasts go before it.
    pub fn push_script_toast_tx(&mut self, title: impl Into<String>, tone: Tone, tx: &mut Tx) {
        let payload = ToastPayload {
            from_script: true,
            ..ToastPayload::new(title.into(), tone)
        };
        self.push_payload_tx(payload, tx);
    }

    fn push_payload_tx(&mut self, payload: ToastPayload, tx: &mut Tx) {
        let now = tx.clock();
        self.last_clock = now;
        let payload = ToastPayload {
            clock_anchored: true,
            ..payload
        };
        self.push_toast_inner(payload, now);
        crate::ui::live_clock::sync_toast_wake(self, tx);
    }

    fn push_toast_inner(&mut self, payload: ToastPayload, now: f64) {
        let secs = payload.duration_secs;
        let key = format!("{:?}:{}", payload.tone, payload.title);
        drop(self.toast_stack.step(ToastEvent::Shown {
            key,
            options: payload,
            secs: Some(secs),
            now,
        }));
        while self.toast_stack.entries().len() > MAX_STORED_TOASTS {
            let entries = self.toast_stack.entries();
            let of_script = entries.iter().find(|e| e.options.from_script);
            if let Some(oldest_id) = of_script.or(entries.first()).map(|e| e.id) {
                drop(self.toast_stack.step(ToastEvent::Dismissed {
                    id: Some(oldest_id),
                    now,
                }));
                self.toast_hovered_ids.remove(&oldest_id);
                self.toast_focused_ids.remove(&oldest_id);
            } else {
                break;
            }
        }
        self.toast_wake_dirty = true;
    }

    pub fn dismiss_toast(&mut self, id: u64) {
        let now = self.last_clock;
        drop(
            self.toast_stack
                .step(ToastEvent::Dismissed { id: Some(id), now }),
        );
        self.toast_hovered_ids.remove(&id);
        self.toast_focused_ids.remove(&id);
        self.toast_wake_dirty = true;
    }

    pub fn dismiss_toast_tx(&mut self, id: u64, tx: &mut Tx) {
        let now = tx.clock();
        self.last_clock = now;
        drop(
            self.toast_stack
                .step(ToastEvent::Dismissed { id: Some(id), now }),
        );
        self.toast_hovered_ids.remove(&id);
        self.toast_focused_ids.remove(&id);
        self.prune_toast_interaction_ids(now);
        crate::ui::live_clock::sync_toast_wake(self, tx);
    }

    /// Pauses or resumes toast auto-dismissal as the pointer enters or leaves toast `id`.
    pub fn handle_toast_hover(&mut self, id: u64, inside: bool, tx: &mut Tx) {
        if inside {
            self.toast_hovered_ids.insert(id);
        } else {
            self.toast_hovered_ids.remove(&id);
        }
        self.sync_toast_interaction_pause(tx);
    }

    /// Pauses or resumes toast auto-dismissal as keyboard focus enters or leaves toast `id`.
    pub fn handle_toast_focus_within(&mut self, id: u64, focused: bool, tx: &mut Tx) {
        if focused {
            self.toast_focused_ids.insert(id);
        } else {
            self.toast_focused_ids.remove(&id);
        }
        self.sync_toast_interaction_pause(tx);
    }

    fn sync_toast_interaction_pause(&mut self, tx: &mut Tx) {
        let now = tx.clock();
        self.last_clock = now;
        self.anchor_unclocked_toasts(now);
        self.prune_toast_interaction_ids(now);
        crate::ui::live_clock::sync_toast_wake(self, tx);
    }

    /// Anchors any toasts pushed without a `Tx` clock to `now` so idle-gap pushes never expire
    /// prematurely.
    pub(crate) fn anchor_unclocked_toasts(&mut self, now: f64) {
        for entry in self.toast_stack.entries_mut() {
            if !entry.options.clock_anchored {
                entry.options.clock_anchored = true;
                entry.timer = match entry.timer {
                    ToastTimer::Running { .. } => ToastTimer::Running {
                        due: now + entry.options.duration_secs,
                    },
                    ToastTimer::Paused { .. } => ToastTimer::Paused {
                        left: entry.options.duration_secs,
                    },
                    ToastTimer::Forever => ToastTimer::Forever,
                };
            }
        }
    }

    /// Drops hover/focus ids for dismissed toasts and aligns [`rune_kit::ToastStack`]'s pause state at `now`.
    pub(crate) fn prune_toast_interaction_ids(&mut self, now: f64) {
        let live_ids: HashSet<u64> = self.toast_stack.entries().iter().map(|e| e.id).collect();
        self.toast_hovered_ids.retain(|id| live_ids.contains(id));
        self.toast_focused_ids.retain(|id| live_ids.contains(id));

        let should_pause = !self.toast_hovered_ids.is_empty() || !self.toast_focused_ids.is_empty();
        let is_paused = self.toast_stack.stack().expanded();
        if should_pause && !is_paused {
            drop(self.toast_stack.step(ToastEvent::PointerOver { now }));
        } else if !should_pause && is_paused {
            drop(self.toast_stack.step(ToastEvent::PointerLeft { now }));
        }
    }

    /// The toasts that show, oldest first: the newest ones, and the app's own before those of
    /// scripts. A script can't hide its error behind what it says.
    pub fn visible_toasts(&self) -> Vec<&ToastEntry<ToastPayload>> {
        let mut toasts: Vec<_> = self.toast_stack.entries().iter().rev().collect();
        toasts.sort_by_key(|toast| toast.options.from_script);
        toasts.truncate(VISIBLE);
        toasts.sort_by_key(|toast| toast.id);
        toasts
    }

    /// Number of active toasts currently held in [`Self::toast_stack`].
    pub fn toast_count(&self) -> usize {
        self.toast_stack.entries().len()
    }

    /// Returns `true` when any active toast title contains `needle`.
    pub fn has_toast(&self, needle: &str) -> bool {
        self.toast_stack
            .entries()
            .iter()
            .any(|e| e.options.title.contains(needle))
    }

    /// Returns `true` when any active error toast title contains `needle`.
    pub fn has_error_toast(&self, needle: &str) -> bool {
        self.toast_stack
            .entries()
            .iter()
            .any(|e| e.options.is_error() && e.options.title.contains(needle))
    }

    /// Collects native desktop notifications for newly arrived `NeedsYou` items.
    ///
    /// The very first attention snapshot seeds `notified_attention_ids` without emitting any
    /// notifications so startup never spams the operator. Later snapshots emit up to
    /// [`MAX_NOTIFICATION_BATCH`] individual notifications, or one summary notification when a
    /// larger reconnect burst arrives at once.
    pub fn collect_new_attention_notifications(&mut self) -> Vec<rune_notify::Notification> {
        let needs: Vec<NeedView> = self
            .overview
            .as_ref()
            .map(|o| o.needs_you().to_vec())
            .unwrap_or_default();

        if !self.attention_seeded {
            self.attention_seeded = true;
            for need in &needs {
                let id = need.attention_id();
                if !id.is_empty() {
                    self.record_notified_attention_id(&id, &needs);
                }
            }
            return Vec::new();
        }

        let mut new_needs: Vec<&NeedView> = Vec::new();
        for need in &needs {
            let id = need.attention_id();
            if id.is_empty() || self.notified_attention_ids.contains(&id) {
                continue;
            }
            new_needs.push(need);
        }
        if new_needs.is_empty() {
            return Vec::new();
        }

        let new_ids: Vec<String> = new_needs.iter().map(|n| n.attention_id()).collect();
        let notifications = self.build_attention_notifications(&new_needs);
        for id in new_ids {
            self.record_notified_attention_id(&id, &needs);
        }
        notifications
    }

    pub(super) fn process_attention_notifications(&mut self) {
        self.sync_attention();
        let notifications = self.collect_new_attention_notifications();
        if notifications.is_empty() {
            return;
        }
        if !self.is_scene_fixture
            && !cfg!(test)
            && !rune::is_headless()
            && !rune_notify::app_focused()
        {
            for notification in &notifications {
                let _ = rune_notify::post(notification);
            }
        }
    }

    fn record_notified_attention_id(&mut self, id: &str, active_needs: &[NeedView]) {
        if self.notified_attention_ids.len() >= MAX_NOTIFIED_ATTENTION_IDS
            && !self.notified_attention_ids.contains(id)
        {
            let active: HashSet<String> = active_needs
                .iter()
                .map(NeedView::attention_id)
                .filter(|nid| !nid.is_empty())
                .collect();
            self.notified_attention_ids
                .retain(|existing| active.contains(existing));
            if self.notified_attention_ids.len() >= MAX_NOTIFIED_ATTENTION_IDS {
                self.notified_attention_ids.clear();
            }
        }
        self.notified_attention_ids.insert(id.to_owned());
    }

    fn build_attention_notifications(
        &self,
        new_needs: &[&NeedView],
    ) -> Vec<rune_notify::Notification> {
        if new_needs.is_empty() {
            return Vec::new();
        }
        if new_needs.len() > MAX_NOTIFICATION_BATCH {
            let title = format!("{} items need attention", new_needs.len());
            let first = new_needs[0].title();
            let rest = new_needs.len() - 1;
            let body = format!("{first} and {rest} more");
            return vec![
                rune_notify::Notification::new("usine-attention-summary", title)
                    .body(body)
                    .info("kind", "summary"),
            ];
        }
        new_needs
            .iter()
            .map(|need| self.notification_for_need(need))
            .collect()
    }

    fn notification_for_need(&self, need: &NeedView) -> rune_notify::Notification {
        let title = need.title();
        let body = need.summary();
        let mut notif = rune_notify::Notification::new(need.attention_id(), title).body(body);

        let repo = need.repository();
        let project = repo.as_deref().and_then(|r| self.project_for_repository(r));
        let item_number = need_item_number(need);

        if let Some(run_id) = need.run_id() {
            notif = notif.info("kind", "run").info("run_id", run_id);
            if let Some(proj) = project {
                notif = notif.info("project", proj);
            }
            if let Some(r) = repo {
                notif = notif.info("repository", r);
            }
            if let Some(num) = item_number {
                notif = notif.info("number", num.to_string());
            }
        } else if let (Some(proj), Some(r), Some(num)) =
            (project.clone(), repo.clone(), item_number)
        {
            notif = notif
                .info("kind", "task")
                .info("project", proj)
                .info("repository", r)
                .info("number", num.to_string());
        } else {
            notif = notif.info("kind", "overview");
            if let Some(proj) = project {
                notif = notif.info("project", proj);
            }
        }
        notif
    }

    /// Routes a native desktop notification click to the matching Task, Run, or Overview screen.
    pub fn handle_notification_click(&mut self, click: rune_notify::Click, tx: &mut Tx) {
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.palette_open = false;

        let kind = click.get("kind");
        let project = click.get("project").map(ToOwned::to_owned);
        let repository = click.get("repository").map(ToOwned::to_owned);
        let number = click.get("number").and_then(|n| n.parse::<u64>().ok());
        let run_id = click.get("run_id").map(ToOwned::to_owned);

        let target = match kind {
            Some("task") => match (project.clone(), number) {
                (Some(proj), Some(num)) => {
                    let repo = repository
                        .or_else(|| self.project_by_id(&proj).map(|p| p.repository.clone()));
                    match repo {
                        Some(r) => Route::TaskDetail {
                            project: proj,
                            repository: r,
                            number: num,
                        },
                        None => Route::Overview,
                    }
                }
                _ => Route::Overview,
            },
            Some("run") => match run_id {
                Some(rid) => Route::RunDetail {
                    project,
                    run_id: rid,
                },
                None => Route::Overview,
            },
            _ => {
                if let Some(rid) = run_id {
                    Route::RunDetail {
                        project,
                        run_id: rid,
                    }
                } else if let (Some(proj), Some(num)) = (project.clone(), number) {
                    let repo = repository
                        .or_else(|| self.project_by_id(&proj).map(|p| p.repository.clone()));
                    match repo {
                        Some(r) => Route::TaskDetail {
                            project: proj,
                            repository: r,
                            number: num,
                        },
                        None => Route::Overview,
                    }
                } else {
                    Route::Overview
                }
            }
        };

        tx.instant();
        self.request_navigate(target);
    }
}

fn need_item_number(need: &NeedView) -> Option<u64> {
    if let Some(num) = need
        .raw
        .get("item")
        .and_then(|item| item.get("number"))
        .and_then(serde_json::Value::as_u64)
    {
        return Some(num);
    }
    need.item_label()
        .and_then(|label| label.rsplit_once('#'))
        .and_then(|(_, num)| num.parse::<u64>().ok())
}
