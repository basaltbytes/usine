//! Toast stack lifecycle, interaction pause tracking, and `rune-notify` attention notifications.

use std::collections::HashSet;
use std::ops::ControlFlow;
use std::sync::mpsc;

use rune::Tx;
use rune_kit::toast_stack::{ToastEntry, VISIBLE};
use rune_kit::{ToastEvent, ToastTimer};
use tracing::warn;
use usine_rune_core::api::types::NeedView;

use super::attention::need_number;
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

/// Hands a notification to the system without waiting for it.
pub(crate) type Post = Box<dyn Fn(&rune_notify::Notification)>;

/// Calls `post` for each notification, in order, on a thread of its own: on Linux, the first one
/// waits for the desktop's notification service. `post` tells whether the system took it.
pub(crate) fn post_in_background(
    post: impl Fn(&rune_notify::Notification) -> bool + Send + 'static,
) -> Post {
    let (queue, queued) = mpsc::channel();
    let each = move |notification: rune_notify::Notification| {
        if !post(&notification) {
            warn!("The system didn't take a notification");
        }
        ControlFlow::Continue(())
    };
    if let Err(err) = rune::task::serve("usine-notifications", queued, each) {
        warn!(error = %err, "Could not start the thread that posts notifications");
    }
    Box::new(move |notification| {
        if queue.send(notification.clone()).is_err() {
            warn!("Dropped a notification: the thread that posts them is gone");
        }
    })
}

/// Where system notifications go, and whether the operator would miss a toast.
#[derive(Default)]
pub(super) struct Notifier {
    post: Option<Post>,
    pub(super) window_focused: bool,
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
        self.post_notifications(&notifications);
    }

    /// Posts system notifications while the operator is in another app.
    pub(super) fn post_notifications(&self, notifications: &[rune_notify::Notification]) {
        // `rune_notify::app_focused` never tells on Linux. A window can keep its focus when it hides.
        let in_front = self.notifier.window_focused && !self.window_hidden();
        if let Some(post) = self.notifier.post.as_ref().filter(|_| !in_front) {
            notifications.iter().for_each(post);
        }
    }

    /// Without this, as in a scene or a headless run, the app posts no notification.
    pub(crate) fn post_through(&mut self, post: Post) {
        self.notifier.post = Some(post);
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
        let notification = rune_notify::Notification::new(need.attention_id(), need.title());
        self.with_need_page(notification.body(need.summary()), need)
    }

    /// Tells that the run of an entry wasn't approved, and why.
    pub(super) fn refusal_notification(
        &self,
        need: &NeedView,
        reason: &str,
    ) -> rune_notify::Notification {
        let title = match (need_number(need), need.item_source(), need.loop_name()) {
            (Some(number), _, _) => format!("Couldn't approve #{number}"),
            (None, Some(item), _) => format!("Couldn't approve {}", item.label),
            (None, None, Some(name)) => format!("Couldn't approve the run of {name}"),
            (None, None, None) => "Couldn't approve the run".to_owned(),
        };
        let id = format!("usine-refused-{}", need.attention_id());
        self.with_need_page(rune_notify::Notification::new(id, title).body(reason), need)
    }

    /// Stores what [`Self::need_page`] needs, so that a press on the notification opens the entry.
    fn with_need_page(
        &self,
        notification: rune_notify::Notification,
        need: &NeedView,
    ) -> rune_notify::Notification {
        let details = self.need_details(need).into_iter();
        details.fold(notification, |n, (key, value)| n.info(key, value))
    }

    fn need_details(&self, need: &NeedView) -> Vec<(&'static str, String)> {
        let repository = need.repository();
        let project = repository
            .as_deref()
            .and_then(|r| self.project_for_repository(r));
        let number = need_number(need).map(|number| number.to_string());
        let run = need.run_id().map(str::to_owned);
        let kind = if run.is_some() {
            "run"
        } else if project.is_some() && number.is_some() {
            "task"
        } else {
            "overview"
        };
        let details = [
            ("kind", Some(kind.to_owned())),
            ("run_id", run),
            ("project", project),
            ("repository", repository),
            ("number", number),
        ];
        let present = details.into_iter().filter_map(|(k, v)| Some((k, v?)));
        present.collect()
    }

    /// The page of an entry, from the details of its notification.
    fn need_page<'a>(&self, detail: impl Fn(&str) -> Option<&'a str>) -> Route {
        let project = detail("project").map(ToOwned::to_owned);
        if let Some(run) = detail("run_id") {
            return Route::RunDetail {
                project,
                run_id: run.to_owned(),
            };
        }
        let number = detail("number").and_then(|number| number.parse().ok());
        let (Some(project), Some(number)) = (project, number) else {
            return Route::Overview;
        };
        let repository = detail("repository").map(ToOwned::to_owned);
        repository
            .or_else(|| Some(self.project_by_id(&project)?.repository.clone()))
            .map_or(Route::Overview, |repository| Route::TaskDetail {
                project,
                repository,
                number,
            })
    }

    /// Opens the page that the notification of an entry opens. Returns false when the entry is gone.
    pub(crate) fn open_need(&mut self, entry: &str, tx: &mut Tx) -> bool {
        let Some(need) = self.active_need(entry) else {
            tracing::info!(entry, "Opened no entry: it is gone");
            return false;
        };
        let details = self.need_details(need);
        let detail = |key: &str| {
            let found = details.iter().find(|(name, _)| *name == key);
            found.map(|(_, value)| value.as_str())
        };
        let page = self.need_page(detail);
        self.open_from_outside(page, tx);
        true
    }

    /// Shows the window on the Task, Run, or Overview screen that a clicked notification is about.
    pub fn handle_notification_click(&mut self, click: rune_notify::Click, tx: &mut Tx) {
        self.show_window(None);
        let page = self.need_page(|key| click.get(key));
        self.open_from_outside(page, tx);
    }

    /// Opens a page that the operator picked outside the window, over what the window shows.
    fn open_from_outside(&mut self, page: Route, tx: &mut Tx) {
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.palette_open = false;
        tx.instant();
        self.request_navigate(page);
        self.sync_workspace(tx);
    }
}
