//! Shared native Settings design system, unified diff renderer, and configuration entity
//! editor scaffold (structured form + YAML/Markdown/JSON text mode, conflict resolution,
//! validation diagnostics, preflight/restart notices, delete confirmation, and 2-step create).

mod create;
mod diagnostics;
mod diff;
mod draft;
pub(crate) use draft::{DraftCheck, apply_draft, poll_draft};
mod primitives;
mod shell;
mod text;

#[cfg(test)]
mod tests;

pub use self::create::{create_entity_panel, entity_editor_placeholder};
pub use self::diagnostics::render_write_error_banner;
pub use self::diff::{
    DiffLine, DiffLineKind, compute_line_diff, format_revision_value, unified_diff_view,
};
pub use self::primitives::{
    EditorLayout, PageKind, choice_pills, fact_row, field_block, field_divider, field_row,
    settings_card, settings_page, settings_page_header, status_pill, toggle_switch,
    two_step_danger_button,
};
pub use self::shell::{
    EntityEditorConfig, dispatch_entity_save, entity_editor_shell, field_problem,
};
pub(crate) use self::text::format_agent_markdown;
pub use self::text::generate_save_token;
