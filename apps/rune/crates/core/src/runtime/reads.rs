//! A validator lives for exactly as long as its response, scoped to one server generation.

use crate::api::client::{ApiError, Conditional, Tagged};
use crate::api::types::{
    AttentionView, ConfigurationCapabilitiesView, ConfigurationView, ConversationListResponse,
    DeskView, FactoryOverview, ModelCatalog, ProjectView, RunStatisticsView, StatisticsView,
    StatisticsWindow,
};
use crate::commands::BackendEvent;
use crate::runtime::fetch::FetchCtx;
use std::sync::{Arc, PoisonError};
use std::{collections::HashMap, hash::Hash};
use tokio::sync::Mutex;
use tracing::info;

#[derive(Default, Debug)]
pub(super) struct Reads {
    writes: Writes,
    pub navigation: Read<FactoryOverview>,
    pub attention: Read<AttentionView>,
    pub desk: Read<DeskView>,
    pub projects: ByKey<(String, bool), ProjectView>,
    pub configuration: Read<ConfigurationView>,
    pub capabilities: Read<ConfigurationCapabilitiesView>,
    pub models: Read<ModelCatalog>,
    pub conversations: Read<ConversationListResponse>,
    pub statistics: ByKey<StatisticsWindow, StatisticsView>,
    pub run_statistics: ByKey<StatisticsWindow, RunStatisticsView>,
}

#[derive(Debug)]
pub(super) struct ByKey<K, T>(Mutex<HashMap<K, Arc<Read<T>>>>);

impl<K, T> Default for ByKey<K, T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<K: Hash + Eq, T> ByKey<K, T> {
    pub async fn get(&self, key: K) -> Arc<Read<T>> {
        self.0.lock().await.entry(key).or_default().clone()
    }
}

#[derive(Debug)]
pub(super) struct Read<T>(Mutex<Option<Tagged<T>>>);

impl<T> Default for Read<T> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

impl<T: Clone> Read<T> {
    pub async fn refresh(
        &self,
        get: impl AsyncFnOnce(Option<&str>) -> Result<Conditional<T>, ApiError>,
    ) -> Result<Option<T>, ApiError> {
        let mut current = self.0.lock().await;
        let tag = current.as_ref().and_then(|entry| entry.etag.as_deref());
        match get(tag).await.inspect_err(|_| *current = None)? {
            Conditional::NotModified => Ok(None),
            Conditional::Modified(next) => {
                let value = next.value.clone();
                *current = Some(next);
                Ok(Some(value))
            }
        }
    }

    pub async fn value(&self) -> Option<T> {
        self.0
            .lock()
            .await
            .as_ref()
            .map(|entry| entry.value.clone())
    }

    pub async fn clear(&self) {
        *self.0.lock().await = None;
    }
}

/// Counts the writes that removed an entry from the lists of the app. The lock keeps the count and
/// the event of a write or a read together, and is never held during a request.
#[derive(Default, Debug)]
struct Writes(std::sync::Mutex<u64>);

impl Writes {
    fn lock(&self) -> std::sync::MutexGuard<'_, u64> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The writes that had succeeded when a read started.
#[derive(Clone, Copy, Debug)]
pub(super) struct ReadStart(u64);

impl FetchCtx {
    pub(super) fn read_start(&self) -> ReadStart {
        ReadStart(*self.reads.writes.lock())
    }

    /// Emits the end of a write that removes an entry from **Needs attention** or the desk.
    pub(super) fn finish_write(
        &self,
        error: Option<String>,
        event: impl FnOnce(Option<String>) -> BackendEvent,
    ) {
        let mut writes = self.reads.writes.lock();
        if error.is_none() {
            *writes += 1;
        }
        self.emit(event(error));
    }

    /// Emits a read of those lists, and tells whether it did. It emits none that started before a
    /// successful write, because it can still contain the entry that the write removed. The refresh
    /// after the write replaces it.
    pub(super) fn emit_read(
        &self,
        start: ReadStart,
        slot: &'static str,
        event: BackendEvent,
    ) -> bool {
        let writes = self.reads.writes.lock();
        let current = *writes == start.0;
        if current {
            self.emit(event);
        } else {
            info!(
                slot,
                "Discarded a read that started before a successful write"
            );
        }
        current
    }
}
