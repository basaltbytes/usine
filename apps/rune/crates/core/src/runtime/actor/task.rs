use super::*;
use crate::api::types::TaskView;
use crate::runtime::fetch::PullRevision;
use crate::runtime::refresh::{MergeOrigin, PullKey};

impl RuntimeActor {
    pub(super) fn check_merge(&mut self, repository: String, number: u64, head: Option<String>) {
        if self.client.is_none() {
            self.sink.emit(BackendEvent::ActionFinished {
                label: "Check merge".into(),
                error: Some("Local server is not running".into()),
            });
            return;
        }
        self.dispatch_refresh_slot(
            RefreshSlot::MergeCheck(PullKey { repository, number }),
            SlotOptions {
                merge_head: head,
                merge_origin: MergeOrigin::Operator,
                ..SlotOptions::default()
            },
        );
    }

    pub(super) fn on_task_fetched(
        &mut self,
        requested: TaskKey,
        task: TaskView,
        source: RefreshSource,
    ) {
        if self.active_view.task.as_ref() != Some(&requested) {
            return;
        }
        let canonical = TaskKey {
            repository: task.repository.clone(),
            number: task.number,
        };
        if canonical != requested {
            self.active_view.clear_task_pulls();
            self.active_view.task = Some(canonical.clone());
        }

        let pulls = task.items.iter().filter(|item| item.is_pull_request());
        let newest = pulls.clone().map(|item| item.number).max();
        self.active_view.newest_pull = newest;
        let previous = std::mem::take(&mut self.active_view.open_pulls);
        let mut changed = Vec::new();
        for item in pulls.filter(|item| item.is_open()) {
            let revision = PullRevision {
                state: item.state.clone(),
                head: item.pull_request.as_ref().map(|pr| pr.head.clone()),
            };
            if previous.get(&item.number) != Some(&revision) {
                changed.push((item.number, revision.head.clone()));
            }
            self.active_view.open_pulls.insert(item.number, revision);
        }

        self.sink.emit(BackendEvent::TaskLoaded {
            key: requested,
            task,
            item: None,
            merge: None,
        });

        self.dispatch_refresh_slot(
            RefreshSlot::TaskItem(canonical.clone()),
            SlotOptions {
                source,
                ..SlotOptions::default()
            },
        );
        if let Some(number) = newest.filter(|n| *n != canonical.number) {
            self.dispatch_refresh_slot(
                RefreshSlot::TaskPrItem {
                    task: canonical.clone(),
                    pull: number,
                },
                SlotOptions {
                    source,
                    ..SlotOptions::default()
                },
            );
        }
        for (number, head) in changed {
            self.dispatch_refresh_slot(
                RefreshSlot::MergeCheck(PullKey {
                    repository: canonical.repository.clone(),
                    number,
                }),
                SlotOptions {
                    source,
                    merge_head: head,
                    ..SlotOptions::default()
                },
            );
        }
    }
}
