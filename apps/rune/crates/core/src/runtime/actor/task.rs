use super::*;
use crate::commands::{FileComparison, ReadError, TaskLinks};
use crate::runtime::fetch::TaskRead;
use crate::runtime::refresh::{MergeOrigin, PullKey};

impl RuntimeActor {
    pub(super) fn load_task_runs(&self, repository: String, number: u64, offset: u64) {
        let key = TaskKey { repository, number };
        if let Some(ctx) = self.fetch_ctx() {
            tokio::spawn(async move {
                ctx.fetch_task_runs_page(key, offset).await;
            });
        } else {
            self.sink.emit(BackendEvent::TaskRunsPageLoaded {
                key,
                offset,
                result: Err("Local server is not running".to_owned()),
            });
        }
    }

    pub(super) fn load_task_run_history(&self, repository: String, number: u64) {
        if let Some(ctx) = self.fetch_ctx() {
            tokio::spawn(async move {
                ctx.fetch_task_run_history(repository, number).await;
            });
        } else {
            self.sink.emit(BackendEvent::TaskRunHistoryLoaded {
                repository,
                number,
                result: Err("Local server is not running".to_owned()),
            });
        }
    }

    pub(super) fn load_pull_request_files(&self, project: String, comparison: FileComparison) {
        if let Some(ctx) = self.fetch_ctx() {
            tokio::spawn(async move {
                ctx.fetch_pull_request_files(project, comparison).await;
            });
        } else {
            self.sink.emit(BackendEvent::PullRequestFilesLoaded {
                comparison,
                result: Err("Local server is not running".to_owned()),
                stale_head: false,
            });
        }
    }

    pub(super) fn load_task_review(
        &mut self,
        request: u64,
        project: String,
        anchor: crate::api::types::ConversationAnchorPayload,
        conversation_id: Option<String>,
    ) {
        if self.client.is_some() {
            self.active_view.task_review = Some(crate::runtime::fetch::TaskReviewRead {
                request,
                project,
                anchor,
                conversation_id,
            });
            self.dispatch_refresh_slot(RefreshSlot::TaskReview(request), SlotOptions::default());
        } else {
            self.sink.emit(BackendEvent::TaskReviewLoaded {
                request,
                result: Err("Local server is not running".to_owned()),
            });
        }
    }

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

    /// Takes the answer to a read of `requested`: a page, an unchanged page, or an error. What the
    /// app shows of a task and the validator of its next read stay together: both come from the
    /// answered read that started last.
    pub(super) fn on_task_fetched(
        &mut self,
        requested: TaskKey,
        read: u64,
        task: Result<TaskRead, ReadError>,
        source: RefreshSource,
    ) {
        let mut numbers = vec![requested.clone()];
        let canonical = match &task {
            Ok(TaskRead::Modified(body)) => {
                let key = |number| TaskKey {
                    repository: body.value.repository.clone(),
                    number,
                };
                numbers.extend(body.value.items.iter().map(|item| key(item.number)));
                key(body.value.number)
            }
            Ok(TaskRead::Unchanged(_)) => requested.clone(),
            Err(_) => self.refreshes.task_order.task_of(&requested),
        };
        let open = self.active_view.task.as_ref();
        let requested_open = open == Some(&requested);
        // The open page can have the number of an item of this task, also when another page or a
        // prefetch asked for it.
        let names_open = |open: &TaskKey| {
            let mut names = numbers.iter().chain([&canonical]);
            names.any(|name| {
                name.number == open.number && name.repository.eq_ignore_ascii_case(&open.repository)
            })
        };
        let active = open.is_some_and(names_open);
        if !active {
            info!(
                ?requested,
                ?source,
                "Skipped the linked reads of a task that is not open"
            );
        }
        if !active || canonical != requested {
            // Its page needs them when it opens, also if this read hasn't ended by then.
            self.refreshes
                .freshness
                .forget(&RefreshSlot::Task(requested.clone()));
        }
        let failed = task.is_err();
        if !self.refreshes.task_order.accept(&canonical, &numbers, read) {
            info!(
                ?requested,
                ?canonical,
                read,
                failed,
                "Dropped the answer for a task that a later read overtook"
            );
            if canonical != requested {
                self.sink.emit(BackendEvent::TaskRenamed {
                    key: requested,
                    canonical: canonical.clone(),
                });
            }
            if requested_open {
                self.read_open_task_again(canonical);
            }
            return;
        }
        let (links, etag) = match task {
            Err(error) => {
                if active {
                    self.active_view.task_validator = None;
                }
                let key = requested;
                self.sink.emit(BackendEvent::TaskLoadFailed { key, error });
                return;
            }
            Ok(TaskRead::Modified(body)) => {
                let links = TaskLinks::from(&body.value);
                self.sink.emit(BackendEvent::TaskLoaded {
                    key: requested,
                    task: body.value,
                    etag: body.etag.clone(),
                    item: None,
                    merge: None,
                });
                (links, body.etag)
            }
            Ok(TaskRead::Unchanged(validator)) => {
                let held = self.active_view.task_validator.as_ref();
                if active && held.map(|held| &held.etag) != Some(&validator.etag) {
                    info!(
                        ?requested,
                        read, "The open task changed during a read that found it unchanged"
                    );
                    self.read_open_task_again(canonical);
                    return;
                }
                (validator.links, Some(validator.etag))
            }
        };
        if !active {
            return;
        }
        self.name_open_task(&canonical);
        self.active_view.task_validator = etag.map(|etag| TaskValidator {
            etag,
            links: links.clone(),
        });
        let previous = std::mem::replace(&mut self.active_view.task_links, links);
        let newest = self.active_view.task_links.newest_pr_number;
        let changed: Vec<_> = self
            .active_view
            .task_links
            .open_prs
            .iter()
            .filter(|(number, revision)| previous.open_prs.get(number) != Some(*revision))
            .map(|(number, revision)| (*number, revision.head.clone()))
            .collect();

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

    /// Reads the open task under the name that the server uses, after a reply that can't tell what
    /// its page shows.
    fn read_open_task_again(&mut self, canonical: TaskKey) {
        self.name_open_task(&canonical);
        self.dispatch_refresh_slot(RefreshSlot::Task(canonical), SlotOptions::default());
    }

    fn name_open_task(&mut self, canonical: &TaskKey) {
        if self.active_view.task.as_ref() != Some(canonical) {
            self.active_view.clear_task_pulls();
            self.active_view.task = Some(canonical.clone());
            self.active_view.task_validator = None;
        }
    }
}
