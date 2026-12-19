//! A validator lives for exactly as long as its response, scoped to one server generation.

use crate::api::client::{ApiError, Conditional, Tagged};
use crate::api::types::{
    AttentionView, ConfigurationCapabilitiesView, ConfigurationView, ConversationListResponse,
    DeskView, FactoryOverview, ProjectView, RunStatisticsView, StatisticsView, StatisticsWindow,
};
use std::{collections::HashMap, hash::Hash, sync::Arc};
use tokio::sync::Mutex;

#[derive(Default, Debug)]
pub(super) struct Reads {
    pub navigation: Read<FactoryOverview>,
    pub attention: Read<AttentionView>,
    pub desk: Read<DeskView>,
    pub projects: ByKey<(String, bool), ProjectView>,
    pub configuration: Read<ConfigurationView>,
    pub capabilities: Read<ConfigurationCapabilitiesView>,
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
