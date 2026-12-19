//! Per-resource single-flight coordinator with trailing-edge coalescing.
//!
//! Ensures at most one HTTP refresh runs concurrently per logical [`RefreshSlot`], recording at
//! most one trailing follow-up with merged [`SlotOptions`] whenever additional requests arrive
//! while a slot is already in flight.

use std::collections::HashMap;

use crate::commands::{DetailKey, TaskKey};

impl From<DetailKey> for RefreshSlot {
    fn from(key: DetailKey) -> Self {
        match key {
            DetailKey::Task(key) => Self::Task(key),
            DetailKey::Run(id) => Self::Run(id),
        }
    }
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
    Run(String),
    RunGitHubChanges(String),
    Capabilities,
    Agents,
    Configuration,
    FlowProject(String),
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

/// Per-slot refresh flags merged across coalesced requests while a slot is in flight.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct SlotOptions {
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
        self.overview_full |= other.overview_full;
        self.project_full |= other.project_full;
        self.full_reload |= other.full_reload;
        self.upgrade_member_if_ready |= other.upgrade_member_if_ready;
    }
}

#[derive(Debug)]
struct SlotState {
    pending: bool,
    pending_options: SlotOptions,
}

/// Tracks active and pending single-flight refresh slots for the runtime actor.
#[derive(Default, Debug)]
pub(crate) struct RefreshCoordinator {
    pub(super) reads: std::sync::Arc<super::reads::Reads>,
    pub(super) hover: Option<(RefreshSlot, tokio::time::Instant)>,
    pub(super) hidden: bool,
    pub(super) detail_generation: Option<std::sync::Arc<std::sync::atomic::AtomicU64>>,
    pub(super) freshness: super::freshness::Freshness,
    in_flight: HashMap<RefreshSlot, SlotState>,
}

impl RefreshCoordinator {
    pub fn running(&self, slot: &RefreshSlot) -> bool {
        self.in_flight.contains_key(slot)
    }

    pub fn reset_details(&mut self) {
        self.hover = None;
        if let Some(generation) = self.detail_generation.take() {
            generation.store(u64::MAX, std::sync::atomic::Ordering::Release);
        }
        self.in_flight
            .retain(|slot, _| !matches!(slot, RefreshSlot::Task(_) | RefreshSlot::Run(_)));
    }

    /// Requests a refresh for `slot` with `options`.
    ///
    /// Returns `true` when no fetch is currently in flight for `slot` (the caller must spawn it).
    /// Returns `false` when `slot` is already running, recording a single pending trailing
    /// follow-up and merging `options` into the queued follow-up.
    pub(crate) fn request(&mut self, slot: RefreshSlot, options: SlotOptions) -> bool {
        if let Some(state) = self.in_flight.get_mut(&slot) {
            state.pending = true;
            state.pending_options.merge(options);
            false
        } else {
            self.in_flight.insert(
                slot,
                SlotState {
                    pending: false,
                    pending_options: SlotOptions::default(),
                },
            );
            true
        }
    }

    /// Marks the active fetch for `slot` complete.
    ///
    /// If one or more requests arrived while `slot` was in flight, clears the pending flag and
    /// returns `Some(merged_options)` while keeping `slot` reserved in flight so the caller can
    /// spawn one trailing follow-up (or call [`Self::release`] if `slot` is no longer relevant).
    /// Otherwise removes `slot` from `in_flight` and returns `None`.
    pub(crate) fn complete(&mut self, slot: &RefreshSlot) -> Option<SlotOptions> {
        let next = self.in_flight.get_mut(slot).and_then(|state| {
            if state.pending {
                state.pending = false;
                Some(std::mem::take(&mut state.pending_options))
            } else {
                None
            }
        });
        if next.is_none() {
            self.in_flight.remove(slot);
        }
        next
    }

    /// Releases a reserved in-flight slot without spawning a follow-up (for example when the
    /// active route moved away before a queued trailing refresh could start).
    pub(crate) fn release(&mut self, slot: &RefreshSlot) {
        self.in_flight.remove(slot);
    }

    /// Drops all tracked slots on server stop, restart, or generation bump.
    pub(crate) fn clear(&mut self) {
        self.reset_details();
        self.in_flight.clear();
        self.reads = Default::default();
        self.freshness = Default::default();
    }

    #[cfg(test)]
    pub(crate) fn in_flight_count(&self) -> usize {
        self.in_flight.len()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use tokio::sync::{Notify, mpsc};

    use super::*;

    #[test]
    fn ten_rapid_requests_coalesce_to_one_in_flight_and_one_trailing_followup() {
        let mut coord = RefreshCoordinator::default();
        let slot = RefreshSlot::Project("alpha".to_owned());

        // First request spawns immediately.
        assert!(coord.request(slot.clone(), SlotOptions::default()));
        assert_eq!(coord.in_flight_count(), 1);

        // Nine more rapid requests while in flight must NOT spawn; options merge into trailing.
        for i in 0..9 {
            let opts = SlotOptions {
                project_full: i == 4,
                ..SlotOptions::default()
            };
            assert!(!coord.request(slot.clone(), opts));
        }
        assert_eq!(coord.in_flight_count(), 1);

        // First completion returns exactly ONE trailing follow-up with upgraded `project_full`.
        let trailing = coord.complete(&slot).expect("trailing follow-up expected");
        assert!(trailing.project_full);
        assert_eq!(coord.in_flight_count(), 1);

        // Second completion clears the slot with no further follow-up.
        assert!(coord.complete(&slot).is_none());
        assert_eq!(coord.in_flight_count(), 0);

        // Next request dispatches immediately again.
        assert!(coord.request(slot, SlotOptions::default()));
        assert_eq!(coord.in_flight_count(), 1);
    }

    #[test]
    fn run_slot_merges_full_reload_and_distinct_keys_run_independently() {
        let mut coord = RefreshCoordinator::default();
        let run_a = RefreshSlot::Run("run-a".to_owned());
        let run_b = RefreshSlot::Run("run-b".to_owned());

        assert!(coord.request(run_a.clone(), SlotOptions::default()));
        // Distinct run ID dispatches immediately without waiting on run_a.
        assert!(coord.request(run_b.clone(), SlotOptions::default()));
        assert_eq!(coord.in_flight_count(), 2);

        // Queued tail + queued full reload coalesce to `full_reload = true`.
        assert!(!coord.request(run_a.clone(), SlotOptions::default()));
        assert!(!coord.request(
            run_a.clone(),
            SlotOptions {
                full_reload: true,
                ..SlotOptions::default()
            },
        ));
        assert!(!coord.request(run_a.clone(), SlotOptions::default()));

        let next = coord.complete(&run_a).expect("trailing run_a follow-up");
        assert!(next.full_reload);

        // Releasing an irrelevant slot removes it immediately so future opens are unblocked.
        coord.release(&run_a);
        assert_eq!(coord.in_flight_count(), 1);
        assert!(coord.request(run_a, SlotOptions::default()));

        // Clearing removes everything.
        coord.clear();
        assert_eq!(coord.in_flight_count(), 0);
    }

    #[test]
    fn overview_slot_upgrades_shell_to_full_and_run_github_changes_is_independent() {
        let mut coord = RefreshCoordinator::default();
        assert!(coord.request(RefreshSlot::Overview, SlotOptions::default()));
        assert!(!coord.request(RefreshSlot::Overview, SlotOptions::default()));
        assert!(!coord.request(
            RefreshSlot::Overview,
            SlotOptions {
                overview_full: true,
                upgrade_member_if_ready: true,
                ..SlotOptions::default()
            },
        ));
        let trailing = coord
            .complete(&RefreshSlot::Overview)
            .expect("trailing overview follow-up");
        assert!(trailing.overview_full);
        assert!(trailing.upgrade_member_if_ready);

        // RunGitHubChanges does not block Run tailing on the same run ID.
        let run_slot = RefreshSlot::Run("run-1".to_owned());
        let gh_slot = RefreshSlot::RunGitHubChanges("run-1".to_owned());
        assert!(coord.request(gh_slot.clone(), SlotOptions::default()));
        assert!(coord.request(run_slot.clone(), SlotOptions::default()));
        assert!(coord.complete(&run_slot).is_none());
        assert!(coord.request(run_slot, SlotOptions::default()));
        assert!(coord.complete(&gh_slot).is_none());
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
        assert!(coord.request(slot.clone(), SlotOptions::default()));
        spawn_slot(
            slot.clone(),
            SlotOptions::default(),
            Some(Arc::clone(&gate_first)),
            Some(Arc::clone(&entered_first)),
        );
        entered_first.notified().await;

        // Ten concurrent SSE bursts hit while the first request is in flight.
        for _ in 0..10 {
            assert!(!coord.request(slot.clone(), SlotOptions::default()));
        }

        // Release first flight and drive completions to idle.
        gate_first.notify_one();
        let mut completions = 0usize;
        while let Some(finished) = done_rx.recv().await {
            completions += 1;
            if let Some(next_opts) = coord.complete(&finished) {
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
