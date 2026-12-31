//! Pure Rust Flow layout, model, editing, draft management, and batch save engine.

pub mod drafts;
pub mod edits;
pub mod graph;
pub mod lanes;
pub mod layout;
pub mod loop_text;
pub mod model;
pub mod payload_fields;
pub mod save;
pub mod trace;

#[cfg(test)]
mod tests;

pub use drafts::{
    DirtyCounts, FlowDrafts, LabelDraft, LabelNameProblem, LabelRename, LanesDraft, LoopDraftEntry,
    SaveSummary, StoredEntity, color_problem, description_problem, field_value, name_problem,
    same_json, same_opt_json, with_field,
};
pub use edits::{
    LabelSlot, LoopEdit, MomentLabelKey, OutcomeProblem, ParsedOutcome, TriggerLabelKey,
    apply_edit, can_declare_outcomes, can_remove_start_label, is_valid_outcome_name, label_choices,
    label_edit, outcome_edits, parse_outcome,
};
pub use graph::{
    ACCENT_PALETTE, DEFAULT_LABEL_COLOR, FlowLabel, GITHUB_LABEL_SWATCHES, LabelEffectUse,
    LabelFields, LabelMomentUse, LabelNote, LabelUsage, canonical_label_name, includes_label,
    label_items, label_note, label_row, label_text_color_hex, label_text_color_rgb, label_usage,
    layout_loops, luminance, node_rows, other_start_labels, parse_hex_rgb, project_loops,
    project_quarantined, same_label, usage_loops,
};
pub use lanes::{
    FlowLane, FlowLaneSource, label_lane_names, lane_labels, lane_of, lanes_array_json, lanes_json,
    read_lanes, rename_lane_label, with_lane_label, without_lane_label,
};
pub use layout::{
    EdgeKind, FLOW_SIZES, FlowLayout, FlowSizes, LayoutEdge, LayoutLineInput, LayoutLoopInput,
    LayoutNode, LayoutRowInput, LayoutStartInput, arrowhead_triangle, hit_test_edges, label_slot,
    layout_flow, layout_flow_inputs, sample_rounded_polyline, split_dashed,
};
pub use loop_text::LoopText;
pub use model::{
    EffectTarget, FlowCi, FlowLabels, FlowLine, FlowLoop, FlowOutcome, FlowRow, FlowSelector,
    FlowStart, FlowStream, LabelChange, LabelEffect, Moment, MomentRef, ProblemPlace, is_on_canvas,
    label_effects, line_id, lines, moments, new_loop_template, new_loop_template_on, problem_place,
    problem_place_for_path, read_flow_loop, rows, short_name, start_id, starts, write_flow_loop,
    write_flow_loop_labels,
};
pub use payload_fields::{PayloadGroup, insert_payload_field, payload_groups};
pub use save::{
    EntitySave, EntitySaveBase, EntitySaveFailure, EntitySavePayload, EntitySaveResult,
    EntitySaveStatus, execute_flow_saves, new_save_id, plan_flow_saves, save_failure,
    summarize_save_results,
};
pub use trace::{Focus, LinkedSet, label_node_id, linked, loop_node_id};
