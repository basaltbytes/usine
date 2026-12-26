//! Per-resource single-flight coordinator with trailing-edge coalescing.
//!
//! Ensures at most one HTTP refresh runs concurrently per logical [`RefreshSlot`], recording at
//! most one trailing follow-up with merged [`SlotOptions`] whenever additional requests arrive
//! while a slot is already in flight.

use std::collections::HashMap;
use std::time::Duration;

use tokio::time::Instant;
use tracing::info;

use crate::commands::{DetailKey, TaskKey};

impl From<DetailKey> for RefreshSlot {
    fn from(key: DetailKey) -> Self {
        match key {
            DetailKey::Task(key) => Self::Task(key),
            DetailKey::Run(id) => Self::Run(id),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum MergeOrigin {
    #[default]
    Automatic,
    Operator,
}

/// Logical read slot governed by single-flight deduplication.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RefreshSlot {
    Session,
    Overview,
    Attention,
    Desk,
    Project(String),
    UnfoldedLane(String, String),
    Task(TaskKey),
    TaskReview(u64),
    /// The issue or pull request that names the task on the page `task`.
    TaskItem {
        task: TaskKey,
        number: u64,
    },
    TaskPrItem {
        task: TaskKey,
        pull: u64,
    },
    MergeCheck {
        task: TaskKey,
        pull: u64,
    },
    Run(String),
    RunGitHubChanges(String),
    Capabilities,
    Agents,
    Configuration,
    FlowProject(String),
    Computers,
    ConversationStatus,
    Conversations,
    UnreadConversations,
    ActiveConversation,
    Setup,
    Providers,
    Statistics,
    RunStatistics,
    Workers,
    Members,
    GitHubIdentity,
    Upgrade,
    SupervisorGrants,
    SupervisorActions,
    Tokens,
    ConfigRevisions,
    ConfigRepositories,
    RepoLabels(String),
    Plugins,
    PluginOperations,
}

impl RefreshSlot {
    pub(super) fn is_detail(&self) -> bool {
        matches!(
            self,
            Self::TaskReview(_)
                | Self::Task(_)
                | Self::TaskItem { .. }
                | Self::TaskPrItem { .. }
                | Self::MergeCheck { .. }
                | Self::Run(_)
        )
    }

    fn interval(&self, audience: Audience) -> Duration {
        match self {
            Self::Desk if audience == Audience::MenuBar => Duration::from_secs(10),
            Self::TaskReview(_) | Self::Run(_) | Self::ActiveConversation => {
                Duration::from_millis(250)
            }
            Self::Desk
            | Self::Overview
            | Self::Attention
            | Self::Project(_)
            | Self::UnfoldedLane(..)
            | Self::Task(_)
            | Self::TaskItem { .. }
            | Self::TaskPrItem { .. }
            | Self::MergeCheck { .. }
            | Self::RunGitHubChanges(_)
            | Self::Conversations
            | Self::UnreadConversations => Duration::from_secs(1),
            Self::Statistics | Self::RunStatistics => Duration::from_secs(10),
            _ => Duration::ZERO,
        }
    }

    pub(crate) fn can_run_live(&self, audience: Audience) -> bool {
        match audience {
            Audience::Window => true,
            Audience::MenuBar => {
                matches!(
                    self,
                    Self::Attention | Self::UnreadConversations | Self::Desk
                )
            }
            Audience::Nobody => matches!(self, Self::Attention | Self::UnreadConversations),
        }
    }
}

/// Where the operator can see what a live refresh reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Audience {
    Window,
    /// The window is hidden, and the menu of the icon lists the running runs.
    MenuBar,
    /// Only the app badge and system notifications.
    Nobody,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum RefreshSource {
    #[default]
    Direct,
    Prefetch,
    AfterWrite,
    Live,
}

/// Per-slot refresh flags merged across coalesced requests while a slot is in flight.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SlotOptions {
    /// Only event-stream reads wait for the interval and a visible window.
    pub source: RefreshSource,
    pub merge_head: Option<String>,
    pub merge_origin: MergeOrigin,
    /// Upgrades a [`RefreshSlot::Overview`] fetch from `shell` view to `full` view.
    pub overview_full: bool,
    /// Upgrades a [`RefreshSlot::Project`] fetch from `board` view to `full` view.
    pub project_full: bool,
    /// Forces a full reload for [`RefreshSlot::Run`] instead of an incremental `?after=` tail.
    pub full_reload: bool,
    /// Attempts a local member-session upgrade after [`RefreshSlot::Overview`] reports ready.
    pub upgrade_member_if_ready: bool,
}

impl SlotOptions {
    pub(crate) fn merge(&mut self, other: Self) {
        if other.source != RefreshSource::Live {
            self.source = RefreshSource::Direct;
        }
        self.merge_head = other.merge_head;
        if other.merge_origin == MergeOrigin::Operator {
            self.merge_origin = MergeOrigin::Operator;
        }
        self.overview_full |= other.overview_full;
        self.project_full |= other.project_full;
        self.full_reload |= other.full_reload;
        self.upgrade_member_if_ready |= other.upgrade_member_if_ready;
    }
}

#[derive(Default, Debug)]
struct SlotState {
    last_start: Option<Instant>,
    in_flight: bool,
    pending: Option<SlotOptions>,
    /// Why the hidden window holds `pending`, once the log tells it.
    hold: Option<Hold>,
}

/// Why a live read waits longer than it does while the window shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Hold {
    /// Nothing outside the window shows what it reads.
    Unseen,
    /// The menu of the icon follows it at a longer interval.
    LongerInterval,
}

impl SlotState {
    fn deadline(&self, slot: &RefreshSlot, audience: Audience, now: Instant) -> Option<Instant> {
        let options = self.pending.as_ref()?;
        if self.in_flight {
            return None;
        }
        if options.source != RefreshSource::Live {
            return Some(now);
        }
        if !slot.can_run_live(audience) {
            return None;
        }
        Some(
            self.last_start
                .map_or(now, |start| start + slot.interval(audience)),
        )
    }

    fn start(
        &mut self,
        slot: &RefreshSlot,
        audience: Audience,
        now: Instant,
    ) -> Option<SlotOptions> {
        if self.deadline(slot, audience, now)? > now {
            return None;
        }
        self.in_flight = true;
        self.last_start = Some(now);
        self.hold = None;
        self.pending.take()
    }

    fn hold(&self, slot: &RefreshSlot, audience: Audience, now: Instant) -> Option<Hold> {
        let pending = self.pending.as_ref()?;
        if self.in_flight || pending.source != RefreshSource::Live {
            return None;
        }
        if !slot.can_run_live(audience) {
            return Some(Hold::Unseen);
        }
        let longer = slot.interval(audience) > slot.interval(Audience::Window);
        let waits = self.deadline(slot, audience, now)? > now;
        (longer && waits).then_some(Hold::LongerInterval)
    }

    /// Logs when the hidden window starts to hold the pending read, or holds it for another reason.
    /// The notices that arrive during the wait log nothing.
    fn log_hold(&mut self, slot: &RefreshSlot, audience: Audience, now: Instant) {
        let hold = self.hold(slot, audience, now);
        if hold == self.hold {
            return;
        }
        self.hold = hold;
        let Some(reason) = hold else {
            return;
        };
        let wait = self.deadline(slot, audience, now).map(|at| at - now);
        info!(
            ?slot,
            ?audience,
            ?reason,
            ?wait,
            "Holding a live refresh while the window is hidden"
        );
    }
}

/// A pending request stays in its slot while hidden, in flight, or waiting for its interval.
#[derive(Default, Debug)]
pub(crate) struct RefreshCoordinator {
    pub(super) reads: std::sync::Arc<super::reads::Reads>,
    pub(super) hover: Option<(RefreshSlot, tokio::time::Instant)>,
    pub(super) hidden: bool,
    pub(super) detail_generation: Option<std::sync::Arc<std::sync::atomic::AtomicU64>>,
    pub(super) freshness: super::freshness::Freshness,
    pub(super) task_order: super::task_order::TaskOrder,
    slots: HashMap<RefreshSlot, SlotState>,
}

impl RefreshCoordinator {
    pub fn running(&self, slot: &RefreshSlot) -> bool {
        self.slots.get(slot).is_some_and(|state| state.in_flight)
    }

    pub fn reset_details(&mut self) {
        self.hover = None;
        if let Some(generation) = self.detail_generation.take() {
            generation.store(u64::MAX, std::sync::atomic::Ordering::Release);
        }
        self.slots.retain(|slot, _| !slot.is_detail());
    }

    pub(crate) fn request(
        &mut self,
        slot: &RefreshSlot,
        options: SlotOptions,
        audience: Audience,
    ) -> Option<SlotOptions> {
        let state = self.slots.entry(slot.clone()).or_default();
        match &mut state.pending {
            Some(pending) => pending.merge(options),
            None => state.pending = Some(options),
        }
        let now = Instant::now();
        let start = state.start(slot, audience, now);
        state.log_hold(slot, audience, now);
        start
    }

    pub(crate) fn complete(&mut self, slot: &RefreshSlot) {
        if let Some(state) = self.slots.get_mut(slot) {
            state.in_flight = false;
        }
    }

    pub(crate) fn next_deadline(&self, audience: Audience) -> Option<Instant> {
        let now = Instant::now();
        self.slots
            .iter()
            .filter_map(|(slot, state)| {
                if state.in_flight || state.pending.is_none() {
                    return None;
                }
                state
                    .deadline(slot, audience, now)
                    .or_else(|| Some(now + Duration::from_millis(250)))
            })
            .min()
    }

    pub(crate) fn take_ready(&mut self, audience: Audience) -> Vec<(RefreshSlot, SlotOptions)> {
        let now = Instant::now();
        let mut ready = Vec::new();
        self.slots.retain(|slot, state| {
            if let Some(options) = state.start(slot, audience, now) {
                ready.push((slot.clone(), options));
            }
            state.log_hold(slot, audience, now);
            state.in_flight
                || state.pending.is_some()
                || state
                    .last_start
                    .is_some_and(|start| start + slot.interval(audience) > now)
        });
        ready
    }

    pub(crate) fn clear(&mut self) {
        self.reset_details();
        self.slots.clear();
        self.reads = Default::default();
        self.freshness = Default::default();
        self.task_order = Default::default();
    }

    #[cfg(test)]
    pub(crate) fn in_flight_count(&self) -> usize {
        self.slots.values().filter(|state| state.in_flight).count()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use tokio::sync::{Notify, mpsc};

    use super::*;

    fn live() -> SlotOptions {
        SlotOptions {
            source: RefreshSource::Live,
            ..SlotOptions::default()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn sustained_notices_are_limited_independently_per_view() {
        let mut coord = RefreshCoordinator::default();
        let slots = [
            RefreshSlot::Desk,
            RefreshSlot::Run("a".into()),
            RefreshSlot::Statistics,
            RefreshSlot::Session,
        ];
        let mut starts = [0; 4];
        for tick in 0..100 {
            if tick % 2 == 0 {
                for (i, slot) in slots.iter().enumerate() {
                    if coord.request(slot, live(), Audience::Window).is_some() {
                        starts[i] += 1;
                    }
                }
            }
            for (slot, _) in coord.take_ready(Audience::Window) {
                let index = slots.iter().position(|s| s == &slot).expect("known read");
                starts[index] += 1;
            }
            for slot in &slots {
                coord.complete(slot);
            }
            tokio::time::advance(Duration::from_millis(50)).await;
        }
        assert_eq!(starts, [5, 20, 1, 50]);
    }

    #[tokio::test(start_paused = true)]
    async fn manual_reload_takes_pending_options_and_restarts_the_interval() {
        let mut coord = RefreshCoordinator::default();
        let slot = RefreshSlot::Project("alpha".into());
        assert!(coord.request(&slot, live(), Audience::Window).is_some());
        coord.complete(&slot);
        tokio::time::advance(Duration::from_millis(100)).await;
        assert!(
            coord
                .request(
                    &slot,
                    SlotOptions {
                        project_full: true,
                        ..live()
                    },
                    Audience::Window
                )
                .is_none()
        );
        let reload = coord
            .request(&slot, SlotOptions::default(), Audience::Window)
            .expect("immediate reload");
        assert!(reload.project_full);
        assert!(coord.request(&slot, live(), Audience::Window).is_none());
        coord.complete(&slot);
        assert_eq!(
            coord.next_deadline(Audience::Window),
            Some(Instant::now() + Duration::from_secs(1))
        );
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(coord.take_ready(Audience::Window), vec![(slot, live())]);
    }

    #[tokio::test(start_paused = true)]
    async fn slow_reads_start_one_merged_followup_at_completion() {
        let mut coord = RefreshCoordinator::default();
        let slot = RefreshSlot::Overview;
        assert!(coord.request(&slot, live(), Audience::Window).is_some());
        for i in 0..10 {
            assert!(
                coord
                    .request(
                        &slot,
                        SlotOptions {
                            overview_full: i == 2,
                            upgrade_member_if_ready: i == 3,
                            ..live()
                        },
                        Audience::Window
                    )
                    .is_none()
            );
        }
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(coord.take_ready(Audience::Window).is_empty());
        coord.complete(&slot);
        let ready = coord.take_ready(Audience::Window);
        assert_eq!(ready.len(), 1);
        assert!(ready[0].1.overview_full && ready[0].1.upgrade_member_if_ready);
    }

    #[tokio::test]
    async fn single_flight_guarantees_max_concurrency_of_one_per_slot() {
        let mut coord = RefreshCoordinator::default();
        let (done_tx, mut done_rx) = mpsc::unbounded_channel::<RefreshSlot>();

        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let started_options = Arc::new(Mutex::new(Vec::<SlotOptions>::new()));

        let gate_first = Arc::new(Notify::new());
        let entered_first = Arc::new(Notify::new());

        let spawn_slot = |slot: RefreshSlot,
                          opts: SlotOptions,
                          gate: Option<Arc<Notify>>,
                          entered: Option<Arc<Notify>>| {
            let active = Arc::clone(&active);
            let max_seen = Arc::clone(&max_seen);
            let started_options = Arc::clone(&started_options);
            let done_tx = done_tx.clone();
            tokio::spawn(async move {
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_seen.fetch_max(now, Ordering::SeqCst);
                started_options.lock().expect("lock").push(opts);
                if let Some(entered) = entered {
                    entered.notify_one();
                }
                if let Some(gate) = gate {
                    gate.notified().await;
                }
                active.fetch_sub(1, Ordering::SeqCst);
                done_tx.send(slot).expect("done send");
            });
        };

        let slot = RefreshSlot::Attention;
        assert!(
            coord
                .request(&slot, SlotOptions::default(), Audience::Window)
                .is_some()
        );
        spawn_slot(
            slot.clone(),
            SlotOptions::default(),
            Some(Arc::clone(&gate_first)),
            Some(Arc::clone(&entered_first)),
        );
        entered_first.notified().await;

        // Ten concurrent SSE bursts hit while the first request is in flight.
        for _ in 0..10 {
            assert!(
                !coord
                    .request(&slot, SlotOptions::default(), Audience::Window)
                    .is_some()
            );
        }

        // Release first flight and drive completions to idle.
        gate_first.notify_one();
        let mut completions = 0usize;
        while let Some(finished) = done_rx.recv().await {
            completions += 1;
            coord.complete(&finished);
            if let Some((_, next_opts)) = coord.take_ready(Audience::Window).pop() {
                spawn_slot(finished, next_opts, None, None);
            } else {
                break;
            }
        }

        assert_eq!(max_seen.load(Ordering::SeqCst), 1);
        assert_eq!(completions, 2);
        assert_eq!(started_options.lock().expect("lock").len(), 2);
        assert_eq!(coord.in_flight_count(), 0);
    }
}
