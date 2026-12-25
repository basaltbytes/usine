use super::*;
use crate::api::types::FileChangesScope;
use crate::commands::TaskLinks;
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

    pub(super) fn load_pull_request_files(
        &self,
        project: String,
        repository: String,
        pull_number: u64,
        scope: FileChangesScope,
        base: String,
        head: String,
    ) {
        if let Some(ctx) = self.fetch_ctx() {
            tokio::spawn(async move {
                ctx.fetch_pull_request_files(project, repository, pull_number, scope, base, head)
                    .await;
            });
        } else {
            self.sink.emit(BackendEvent::PullRequestFilesLoaded {
                repository,
                pull_number,
                scope,
                base,
                head,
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

    pub(super) fn on_task_fetched(
        &mut self,
        requested: TaskKey,
        task: TaskRead,
        source: RefreshSource,
    ) {
        let active = self.active_view.task.as_ref() == Some(&requested);
        if !active && source != RefreshSource::Prefetch {
            info!(?requested, "Dropped task response after navigation");
            return;
        }
        let (canonical, links, etag) = match task {
            TaskRead::Modified(body) => {
                let task = body.value;
                let canonical = TaskKey {
                    repository: task.repository.clone(),
                    number: task.number,
                };
                if canonical != requested {
                    self.refreshes
                        .freshness
                        .forget(&RefreshSlot::Task(requested.clone()));
                }
                let links = TaskLinks::from(&task);
                self.sink.emit(BackendEvent::TaskLoaded {
                    key: requested,
                    task,
                    etag: body.etag.clone(),
                    item: None,
                    merge: None,
                });
                (canonical, links, body.etag)
            }
            TaskRead::Unchanged(validator) => (requested, validator.links, Some(validator.etag)),
        };
        if !active {
            return;
        }
        if self.active_view.task.as_ref() != Some(&canonical) {
            self.active_view.clear_task_pulls();
            self.active_view.task = Some(canonical.clone());
        }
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
}
