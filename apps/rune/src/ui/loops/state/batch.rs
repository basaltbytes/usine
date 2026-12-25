//! The results of saving the drafts of the Loops page.

use tracing::info;
use usine_rune_core::api::types::ConfigProblem;
use usine_rune_core::flow::{EntitySaveResult, EntitySaveStatus, lanes_json};

use super::LoopsUiState;

impl LoopsUiState {
    /// Reconciles batch save results and returns `true` when any entity failed or conflicted.
    pub fn handle_save_finished(
        &mut self,
        project: &str,
        results: &[EntitySaveResult],
        summary: &str,
    ) -> bool {
        if self.project.as_deref() != Some(project) {
            return false;
        }
        self.saving = false;
        self.save_summary = Some(summary.to_owned());
        let follows_yaml = self.follows_yaml();
        let mut read_first = Vec::new();

        for res in results {
            if let EntitySaveStatus::Saved { revision } = res.status {
                self.head_number = self.head_number.max(revision);
                if let Some(loop_id) = res.id.strip_prefix("loop:")
                    && let Some(draft) = self.drafts.loops.get(loop_id)
                {
                    let read = self.stored_loops.get(loop_id).map(|(stored, _)| stored);
                    if read.is_some_and(|read| read.number >= revision) {
                        info!(
                            loop_id,
                            revision, "Kept the loop read before its save finished"
                        );
                        read_first.push(loop_id);
                        continue;
                    }
                    let mut updated_stored = read.unwrap_or(&draft.stored).clone();
                    updated_stored.value = draft.value.clone();
                    updated_stored.number = revision;
                    self.stored_loops
                        .insert(loop_id.to_owned(), (updated_stored, draft.flow.clone()));
                } else if res.id == "lanes"
                    && let Some(lanes_draft) = &self.drafts.lanes
                {
                    self.stored_lanes = lanes_draft.lanes.clone();
                    let mut proj_stored = lanes_draft.stored.clone();
                    proj_stored.value = lanes_json(&proj_stored.value, &lanes_draft.lanes);
                    proj_stored.number = revision;
                    self.stored_project = Some(proj_stored);
                }
            }
        }

        let effective_declared_before = self.drafts.declared_labels_after(&self.stored_labels);
        let save_summary = self.drafts.apply_save_results(results);
        if save_summary.remaining.labels == 0 && save_summary.saved.labels > 0 {
            self.stored_labels = effective_declared_before;
        }
        if let Some(open_id) = self.drawer_loop.clone()
            && read_first.contains(&open_id.as_str())
        {
            self.refresh_drawer_buffers(&open_id, follows_yaml);
        }

        self.save_errors.clear();
        let mut had_error = false;
        for res in results {
            match &res.status {
                EntitySaveStatus::Saved { .. } => {
                    if let Some(loop_id) = res.id.strip_prefix("loop:") {
                        self.loop_problems.remove(loop_id);
                    }
                }
                EntitySaveStatus::Skipped { .. } => {
                    had_error = true;
                }
                other => {
                    had_error = true;
                    self.save_errors.insert(res.id.clone(), other.clone());
                    if let EntitySaveStatus::Invalid { problems, .. } = other
                        && let Some(loop_id) = res.id.strip_prefix("loop:")
                    {
                        let mapped: Vec<ConfigProblem> =
                            problems.iter().map(|p| p.to_config_problem()).collect();
                        self.loop_problems.insert(loop_id.to_owned(), mapped);
                    }
                }
            }
        }
        had_error
    }
}
