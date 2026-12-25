use super::*;
use crate::api::types::ItemView;
use crate::runtime::refresh::{MergeOrigin, PullKey};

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
                generation: ReadGeneration {
                    started: my_gen,
                    current: generation.clone(),
                },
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

impl FetchCtx {
    pub async fn fetch_task(
        &self,
        key: TaskKey,
        validator: Option<TaskValidator>,
        source: RefreshSource,
    ) -> bool {
        let etag = validator.as_ref().map(|value| value.etag.as_str());
        let task = match self
            .client
            .task_conditional(&key.repository, key.number, etag)
            .await
        {
            Ok(Conditional::Modified(body)) => TaskRead::Modified(Box::new(body)),
            Ok(Conditional::NotModified) => {
                let Some(validator) = validator else {
                    warn!(?key, "Received 304 without a task validator");
                    return false;
                };
                info!(
                    ?key,
                    status = 304,
                    "Task unchanged, refreshing linked items"
                );
                TaskRead::Unchanged(validator)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(repository = %key.repository, number = key.number, error = %err, "Failed to fetch task detail");
                self.emit(BackendEvent::TaskLoadFailed {
                    key,
                    error: ReadError::from_api(&err, "usine.item_not_found"),
                });
                return false;
            }
        };
        self.send_internal(InternalEvent::TaskFetched {
            generation: ReadGeneration {
                started: self.my_gen,
                current: self.generation.clone(),
            },
            requested: key,
            task,
            source,
        });
        true
    }

    pub async fn fetch_task_item(&self, key: TaskKey) {
        if let Some(item) = self.task_description(&key, key.number).await {
            self.emit(BackendEvent::TaskItemLoaded { key, item });
        }
    }

    pub async fn fetch_task_pr_item(&self, key: TaskKey, pull_number: u64) {
        if let Some(item) = self.task_description(&key, pull_number).await {
            self.emit(BackendEvent::TaskPrItemLoaded {
                key,
                pull_number,
                item,
            });
        }
    }

    async fn task_description(&self, key: &TaskKey, number: u64) -> Option<ItemView> {
        match self.client.item(&key.repository, number, None, None).await {
            Ok(item) => Some(item),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(repository = %key.repository, number, error = %err, "Optional item entries unavailable for task");
                self.emit(BackendEvent::TaskDescriptionFailed {
                    key: key.clone(),
                    number,
                    error: err.to_string(),
                });
                None
            }
        }
    }

    pub async fn fetch_merge_check(
        &self,
        task: Option<&TaskKey>,
        pull: &PullKey,
        head: Option<&str>,
        origin: MergeOrigin,
    ) {
        let result = match self
            .client
            .check_merge(&pull.repository, pull.number, head)
            .await
        {
            Ok(merge) => {
                self.emit(BackendEvent::MergeCheckLoaded {
                    repository: pull.repository.clone(),
                    pull_number: pull.number,
                    merge,
                });
                Ok(())
            }
            Err(err) => {
                info!(?task, pull_request = pull.number, error = %err, "Could not check the pull request");
                self.emit(BackendEvent::MergeCheckFailed {
                    repository: pull.repository.clone(),
                    pull_number: pull.number,
                    error: err.to_string(),
                });
                Err(err)
            }
        };
        if origin == MergeOrigin::Operator {
            self.finish_action("Check merge", result);
        } else if let Err(err) = result {
            self.observe_api_error(&err);
        }
    }
}
