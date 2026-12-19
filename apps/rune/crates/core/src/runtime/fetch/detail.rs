use super::*;

/// Returns the highest sequence present in `detail.transcript` only.
///
/// Never inspects `detail.session_state`, because `TAIL_TRANSCRIPT_LIMIT` caps `transcript` while
/// `session_state` jumps to HEAD; taking max across both would skip unread intermediate rows.
pub(super) fn max_transcript_seq(detail: &RunDetailView) -> u64 {
    detail
        .transcript
        .iter()
        .map(|ev| ev.sequence)
        .max()
        .unwrap_or(0)
}

pub(super) trait RunFetcher: Send + Sync + 'static {
    fn is_remote(&self) -> bool {
        false
    }

    fn fetch_run_detail(
        &self,
        run_id: &str,
    ) -> impl std::future::Future<Output = Result<RunDetailView, ApiError>> + Send;

    fn fetch_run_tail(
        &self,
        run_id: &str,
        after: u64,
    ) -> impl std::future::Future<Output = Result<RunDetailView, ApiError>> + Send;
}

impl RunFetcher for UsineClient {
    fn is_remote(&self) -> bool {
        UsineClient::is_remote(self)
    }

    async fn fetch_run_detail(&self, run_id: &str) -> Result<RunDetailView, ApiError> {
        self.run_detail(run_id).await
    }

    async fn fetch_run_tail(&self, run_id: &str, after: u64) -> Result<RunDetailView, ApiError> {
        self.run_tail(run_id, after).await
    }
}

pub(super) async fn fetch_run_with<F: RunFetcher>(
    fetcher: Arc<F>,
    sink: Arc<dyn EventSink>,
    generation: Arc<AtomicU64>,
    my_gen: u64,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    run_id: &str,
    tail_after: Option<u64>,
) -> bool {
    let tail_cursor = tail_after;
    let append_tail = tail_cursor.is_some();
    let result = match tail_cursor {
        Some(after) => fetcher.fetch_run_tail(run_id, after).await,
        None => fetcher.fetch_run_detail(run_id).await,
    };
    let mut detail = match result {
        Ok(detail) => detail,
        Err(err) => {
            notify_terminal_api_error(&err, fetcher.is_remote(), &generation, my_gen, &internal_tx);
            warn!(run_id = %run_id, append_tail, error = %err, "Failed to fetch run detail");
            if generation.load(Ordering::Acquire) == my_gen {
                sink.emit(BackendEvent::RunLoadFailed {
                    run_id: run_id.to_owned(),
                    error: err.to_string(),
                });
            }
            return false;
        }
    };

    // End-of-run drain loop matching `apps/web/src/lib/runs/transcript/fetch.ts:14-28`: when a
    // tail read sees `!can.cancel.allowed`, drain remaining pages until empty so >500-event bursts
    // aren't truncated when live tailing stops.
    if let Some(after) = tail_cursor
        && !detail.run.can.cancel.allowed
        && !detail.transcript.is_empty()
    {
        let mut last_seq = max_transcript_seq(&detail).max(after);
        let mut drained = std::mem::take(&mut detail.transcript);
        for _ in 0..MAX_DRAIN_PAGES {
            match fetcher.fetch_run_tail(run_id, last_seq).await {
                Ok(next_page) => {
                    let next_max = max_transcript_seq(&next_page);
                    let done = next_page.transcript.is_empty() || next_max <= last_seq;
                    if !next_page.transcript.is_empty() {
                        drained.extend(next_page.transcript);
                    }
                    detail = RunDetailView {
                        transcript: Vec::new(),
                        ..next_page
                    };
                    if done || detail.run.can.cancel.allowed {
                        break;
                    }
                    last_seq = next_max;
                }
                Err(err) => {
                    warn!(
                        run_id = %run_id,
                        after = last_seq,
                        error = %err,
                        "Failed to drain trailing transcript page after run ended"
                    );
                    break;
                }
            }
        }
        drained.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));
        drained.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);
        detail.transcript = drained;
    }

    let max_seq = max_transcript_seq(&detail);
    if generation.load(Ordering::Acquire) == my_gen
        && internal_tx
            .send(InternalEvent::RunSeqObserved {
                generation: my_gen,
                run_id: run_id.to_owned(),
                max_seq,
            })
            .is_err()
    {
        debug!("Runtime actor internal channel closed after run detail fetch");
    }
    if generation.load(Ordering::Acquire) == my_gen {
        sink.emit(BackendEvent::RunLoaded {
            detail,
            append_tail,
            prepend_earlier: false,
            earlier_attempt_id: None,
        });
    }
    true
}

pub(super) trait TaskFetcher: Send + Sync + 'static {
    fn is_remote(&self) -> bool {
        false
    }

    fn fetch_task_view(
        &self,
        repository: String,
        number: u64,
        etag: Option<&str>,
    ) -> impl std::future::Future<Output = Result<Conditional<TaskView>, ApiError>> + Send;

    fn fetch_item_view(
        &self,
        repository: String,
        number: u64,
    ) -> impl std::future::Future<Output = Result<ItemView, ApiError>> + Send;

    fn fetch_merge_check(
        &self,
        repository: String,
        pull_number: u64,
        head: Option<String>,
    ) -> impl std::future::Future<Output = Result<PullRequestMergeCheckView, ApiError>> + Send;
}

impl TaskFetcher for UsineClient {
    fn is_remote(&self) -> bool {
        UsineClient::is_remote(self)
    }

    async fn fetch_task_view(
        &self,
        repository: String,
        number: u64,
        etag: Option<&str>,
    ) -> Result<Conditional<TaskView>, ApiError> {
        self.task_conditional(&repository, number, etag).await
    }

    async fn fetch_item_view(&self, repository: String, number: u64) -> Result<ItemView, ApiError> {
        self.item(&repository, number, None, None).await
    }

    async fn fetch_merge_check(
        &self,
        repository: String,
        pull_number: u64,
        head: Option<String>,
    ) -> Result<PullRequestMergeCheckView, ApiError> {
        self.check_merge(&repository, pull_number, head.as_deref())
            .await
    }
}

pub(super) async fn fetch_task_with<F: TaskFetcher>(
    fetcher: Arc<F>,
    sink: Arc<dyn EventSink>,
    generation: Arc<AtomicU64>,
    my_gen: u64,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    key: TaskKey,
    validator: Option<TaskValidator>,
) -> bool {
    let emit = |event: BackendEvent| {
        if generation.load(Ordering::Acquire) == my_gen {
            sink.emit(event);
        }
    };

    let etag = validator.as_ref().map(|v| v.etag.as_str());
    let (
        canonical,
        TaskLinks {
            newest_pr_number,
            open_prs,
        },
    ) = match fetcher
        .fetch_task_view(key.repository.clone(), key.number, etag)
        .await
    {
        Ok(Conditional::NotModified) => {
            info!(slot = ?RefreshSlot::Task(key.clone()), status = 304, "Task unchanged, refreshing linked items and merge checks");
            let Some(validator) = validator else {
                warn!(?key, "Received 304 without a task validator");
                return false;
            };
            (key, validator.links)
        }
        Ok(Conditional::Modified(body)) => {
            let task = body.value;
            let canonical = TaskKey {
                repository: task.repository.clone(),
                number: task.number,
            };
            let links = TaskLinks::from(&task);
            if generation.load(Ordering::Acquire) == my_gen
                && let Err(err) = internal_tx.send(InternalEvent::TaskCanonicalized {
                    generation: my_gen,
                    validator: body.etag.clone().map(|etag| TaskValidator {
                        etag,
                        links: links.clone(),
                    }),
                    requested: key.clone(),
                    canonical: canonical.clone(),
                })
            {
                debug!(error = %err, "Runtime actor dropped before TaskCanonicalized delivery");
            }
            emit(BackendEvent::TaskLoaded {
                etag: body.etag,
                key,
                task,
                item: None,
                merge: None,
            });
            (canonical, links)
        }
        Err(err) => {
            notify_terminal_api_error(&err, fetcher.is_remote(), &generation, my_gen, &internal_tx);
            warn!(
                repository = %key.repository,
                number = key.number,
                error = %err,
                "Failed to fetch task detail"
            );
            emit(BackendEvent::TaskLoadFailed {
                key,
                error: ReadError::from_api(&err, "usine.item_not_found"),
            });
            return false;
        }
    };

    tokio::spawn(async move {
        let emit_bg = |event: BackendEvent| {
            if generation.load(Ordering::Acquire) == my_gen {
                sink.emit(event);
            }
        };

        let item_fut = async {
            match fetcher
                .fetch_item_view(canonical.repository.clone(), canonical.number)
                .await
            {
                Ok(item) => {
                    emit_bg(BackendEvent::TaskItemLoaded {
                        key: canonical.clone(),
                        item,
                    });
                }
                Err(err) => {
                    debug!(
                        repository = %canonical.repository,
                        number = canonical.number,
                        error = %err,
                        "Optional item entries unavailable for task"
                    );
                    emit_bg(BackendEvent::TaskDescriptionFailed {
                        key: canonical.clone(),
                        number: canonical.number,
                        error: err.to_string(),
                    });
                }
            }
        };

        let pr_item_fut = async {
            if let Some(pr_number) = newest_pr_number
                && pr_number != canonical.number
            {
                match fetcher
                    .fetch_item_view(canonical.repository.clone(), pr_number)
                    .await
                {
                    Ok(pr_item) => {
                        emit_bg(BackendEvent::TaskPrItemLoaded {
                            key: canonical.clone(),
                            pull_number: pr_number,
                            item: pr_item,
                        });
                    }
                    Err(err) => {
                        debug!(
                            repository = %canonical.repository,
                            pull_number = pr_number,
                            error = %err,
                            "Optional PR item entries unavailable for task"
                        );
                        emit_bg(BackendEvent::TaskDescriptionFailed {
                            key: canonical.clone(),
                            number: pr_number,
                            error: err.to_string(),
                        });
                    }
                }
            }
        };

        let merges_fut = join_all(open_prs.into_iter().map(|(pr_number, head)| {
            let fetcher = Arc::clone(&fetcher);
            let sink = Arc::clone(&sink);
            let generation = Arc::clone(&generation);
            let repo = canonical.repository.clone();
            async move {
                match fetcher
                    .fetch_merge_check(repo.clone(), pr_number, head)
                    .await
                {
                    Ok(merge) => {
                        if generation.load(Ordering::Acquire) == my_gen {
                            sink.emit(BackendEvent::MergeCheckLoaded {
                                repository: repo,
                                pull_number: pr_number,
                                merge,
                            });
                        }
                    }
                    Err(err) => {
                        debug!(
                            repository = %repo,
                            pr_number,
                            error = %err,
                            "Optional merge check unavailable for task pull request"
                        );
                    }
                }
            }
        }));

        tokio::join!(item_fut, pr_item_fut, merges_fut);
    });
    true
}
