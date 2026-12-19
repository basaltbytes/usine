use chrono::{DateTime, Utc};
use usine_rune_core::api::types::NeedView;

use super::AppState;

impl AppState {
    /// Retains the first observation of each active or dismissed need across refreshes.
    pub(crate) fn sync_attention(&mut self) {
        let Some(overview) = &self.overview else {
            return;
        };
        let now = self
            .deterministic_now_ms
            .and_then(DateTime::from_timestamp_millis)
            .unwrap_or_else(|| DateTime::<Utc>::from(rune::time::system_now()))
            .to_rfc3339();
        self.attention_first_seen = overview
            .needs_you()
            .iter()
            .chain(overview.dismissed_needs())
            .map(|need| {
                let id = need.attention_id();
                let first = self
                    .attention_first_seen
                    .remove(&id)
                    .unwrap_or_else(|| now.clone());
                (id, first)
            })
            .collect();
        if self
            .need_details_id
            .as_ref()
            .is_some_and(|id| !self.attention_first_seen.contains_key(id))
        {
            self.need_details_id = None;
        }
    }

    pub(crate) fn need_time<'a>(
        &'a self,
        need: &'a NeedView,
    ) -> Option<(Option<&'static str>, &'a str)> {
        if let Some(since) = need.str_field("since") {
            return Some((None, since));
        }
        if let Some(last) = need.last_answered_at() {
            return Some((Some("Last answered"), last));
        }
        if let Some(id) = need.run_id()
            && let Some(run) = self
                .overview
                .iter()
                .flat_map(|o| o.projects())
                .chain(self.projects.values())
                .flat_map(|project| project.runs.iter().flatten())
                .chain(self.desk.running.iter().map(|entry| &entry.run))
                .chain(self.desk.last_outcomes.iter().map(|entry| &entry.run))
                .chain(
                    self.desk
                        .not_moving
                        .iter()
                        .filter_map(|entry| entry.stall_run()),
                )
                .find(|run| run.id == id)
        {
            return Some((None, run.closed_at.as_deref().unwrap_or(&run.opened_at)));
        }
        self.attention_first_seen
            .get(&need.attention_id())
            .map(|at| (Some("First seen"), at.as_str()))
    }
}
