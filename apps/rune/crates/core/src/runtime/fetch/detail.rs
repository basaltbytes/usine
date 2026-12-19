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
) {
    let tail_cursor = tail_after.filter(|&after| after > 0);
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
            return;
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
    if max_seq > 0
        && generation.load(Ordering::Acquire) == my_gen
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
}

impl FetchCtx {
    pub fn request_task_refresh(&self, key: TaskKey) {
        self.send_internal(InternalEvent::RefreshTask {
            generation: self.my_gen,
            key,
        });
    }

    pub async fn fetch_task(&self, key: TaskKey, source: RefreshSource) {
        match self.client.task(&key.repository, key.number).await {
            Ok(task) => self.send_internal(InternalEvent::TaskFetched {
                generation: self.my_gen,
                requested: key,
                task: Box::new(task),
                source,
            }),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(repository = %key.repository, number = key.number, error = %err, "Failed to fetch task detail");
                self.emit(BackendEvent::TaskLoadFailed {
                    key,
                    error: ReadError::from_api(&err, "usine.item_not_found"),
                });
            }
        }
    }

    pub async fn fetch_task_item(&self, key: TaskKey, pull: Option<u64>) {
        let number = pull.unwrap_or(key.number);
        match self.client.item(&key.repository, number, None, None).await {
            Ok(item) => self.emit(match pull {
                Some(pull_number) => BackendEvent::TaskPrItemLoaded {
                    key,
                    pull_number,
                    item,
                },
                None => BackendEvent::TaskItemLoaded { key, item },
            }),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(repository = %key.repository, number, error = %err, "Optional item entries unavailable for task");
                self.emit(BackendEvent::TaskDescriptionFailed {
                    key,
                    number,
                    error: err.to_string(),
                });
            }
        }
    }

    pub async fn fetch_merge_check(&self, pull: &TaskKey, head: Option<&str>, report: bool) {
        let result = self
            .client
            .check_merge(&pull.repository, pull.number, head)
            .await
            .map(|merge| {
                self.emit(BackendEvent::MergeCheckLoaded {
                    repository: pull.repository.clone(),
                    pull_number: pull.number,
                    merge,
                });
            });
        if report {
            self.finish_action("Check merge", result);
        } else if let Err(err) = result {
            self.observe_api_error(&err);
            debug!(repository = %pull.repository, number = pull.number, error = %err, "Optional merge check unavailable");
        }
    }
}
