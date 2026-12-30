use super::*;
use crate::commands::{FileComparison, MergeOrigin, ReadError, TaskLinks};
use crate::runtime::fetch::TaskRead;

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

    pub(super) fn check_merge(
        &mut self,
        task: TaskKey,
        pull: u64,
        head: Option<String>,
        request: u64,
    ) {
        if self.client.is_none() {
            let error = "Local server is not running";
            info!(
                ?task,
                pull_request = pull,
                error,
                "Could not check the pull request"
            );
            self.sink.emit(BackendEvent::MergeCheckFailed {
                task,
                pull_number: pull,
                error: error.into(),
                origin: MergeOrigin::Operator(request),
            });
            self.sink.emit(BackendEvent::ActionFinished {
                label: "Check merge".into(),
                error: Some(error.into()),
            });
            return;
        }
        self.dispatch_refresh_slot(
            RefreshSlot::MergeCheck { task, pull },
            SlotOptions {
                merge_head: head,
                merge_origin: MergeOrigin::Operator(request),
                ..SlotOptions::default()
            },
        );
    }

    /// Takes the answer to a read of the page `requested`: a task, an unchanged task, or an error.
    /// What the app shows on a page and the validator of its next read stay together: both come from
    /// the answered read of that page that started last.
    pub(super) fn on_task_fetched(
        &mut self,
        requested: TaskKey,
        read: u64,
        task: Result<TaskRead, ReadError>,
        source: RefreshSource,
    ) {
        if !self.refreshes.task_order.accept(&requested, read) {
            info!(
                ?requested,
                read,
                failed = task.is_err(),
                "Dropped the answer to a read that a later read of the page overtook"
            );
            return;
        }
        let open = self.active_view.task.clone();
        let open = open.filter(|open| open.same_as(&requested));
        if open.is_none() {
            info!(
                ?requested,
                ?source,
                "Skipped the linked reads of a task that is not open"
            );
            // Its page needs them when it opens, also if this read hasn't ended by then.
            self.refreshes
                .freshness
                .forget(&RefreshSlot::Task(requested.clone()));
        }
        let (links, etag) = match task {
            Err(error) => {
                if open.is_some() {
                    self.active_view.task_validator = None;
                }
                let key = requested;
                self.sink.emit(BackendEvent::TaskLoadFailed { key, error });
                return;
            }
            Ok(TaskRead::Modified(body)) => {
                let links = TaskLinks::from(&body.value);
                self.sink.emit(BackendEvent::TaskLoaded {
                    key: requested.clone(),
                    task: body.value,
                    etag: body.etag.clone(),
                    item: None,
                    merge: None,
                });
                (links, body.etag)
            }
            Ok(TaskRead::Unchanged(validator)) => {
                let held = self.active_view.task_validator.as_ref();
                if let Some(page) = &open
                    && held.map(|held| &held.etag) != Some(&validator.etag)
                {
                    info!(
                        ?requested,
                        read, "The open task changed during a read that found it unchanged"
                    );
                    let slot = RefreshSlot::Task(page.clone());
                    self.dispatch_refresh_slot(slot, SlotOptions::default());
                    return;
                }
                (validator.links, Some(validator.etag))
            }
        };
        let Some(page) = open else {
            return;
        };
        self.active_view.task_validator = etag.map(|etag| TaskValidator {
            etag,
            links: links.clone(),
        });
        let previous = std::mem::replace(&mut self.active_view.task_links, links);
        let links = &self.active_view.task_links;
        let (number, newest) = (links.number, links.newest_pr_number);
        let changed: Vec<_> = links
            .open_prs
            .iter()
            .filter(|(number, revision)| previous.open_prs.get(number) != Some(*revision))
            .map(|(number, revision)| (*number, revision.head.clone()))
            .collect();
        if let Some(number) = number {
            self.dispatch_refresh_slot(
                RefreshSlot::TaskItem {
                    task: page.clone(),
                    number,
                },
                SlotOptions {
                    source,
                    ..SlotOptions::default()
                },
            );
        }
        if let Some(pull) = newest.filter(|pull| Some(*pull) != number) {
            self.dispatch_refresh_slot(
                RefreshSlot::TaskPrItem {
                    task: page.clone(),
                    pull,
                },
                SlotOptions {
                    source,
                    ..SlotOptions::default()
                },
            );
        }
        for (pull, head) in changed {
            self.dispatch_refresh_slot(
                RefreshSlot::MergeCheck {
                    task: page.clone(),
                    pull,
                },
                SlotOptions {
                    source,
                    merge_head: head,
                    ..SlotOptions::default()
                },
            );
        }
    }
}
