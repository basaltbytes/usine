//! Shared native Settings design system, unified diff renderer, and configuration entity
//! editor scaffold (structured form + YAML/Markdown/JSON text mode, conflict resolution,
//! validation diagnostics, preflight/restart notices, delete confirmation, and 2-step create).

use rune::{Chord, ChordKey, ChordMod};
use serde_json::{Map, Value};

pub(crate) const SAVE_SHORTCUT: Chord = Chord::new(ChordKey::Enter).with(ChordMod::Primary);

mod create;
mod diagnostics;
mod diff;
mod document;
mod draft;
pub(crate) use draft::{DraftCheck, apply_draft, poll_draft};
mod parts;
mod primitives;
mod section;
mod shell;
mod text;

#[cfg(test)]
mod tests;

pub use self::create::{create_entity_panel, entity_editor_placeholder};
pub use self::diagnostics::render_write_error_banner;
pub use self::diff::{
    DiffLine, DiffLineKind, compute_line_diff, format_revision_value, unified_diff_view,
};
pub(crate) use self::document::{EntityDocument, document_editable, entity_document};
pub use self::primitives::{
    EditorLayout, choice_pills, fact_row, field_block, field_divider, field_row, settings_card,
    settings_page, settings_page_header, status_pill, toggle_switch, two_step_danger_button,
};
pub(crate) use self::section::FormSection;
pub use self::shell::{
    EntityEditorConfig, dispatch_entity_save, entity_editor_shell, field_problem,
};
pub(crate) use self::text::format_agent_markdown;
pub use self::text::generate_save_token;

pub(super) fn set_optional(object: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        object.insert(key.to_owned(), value);
    } else {
        object.remove(key);
    }
}

pub(super) fn ensure_nested_object<'a>(
    parent: &'a mut Map<String, Value>,
    key: &str,
) -> &'a mut Map<String, Value> {
    let entry = parent
        .entry(key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    match entry.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("nested entry was just initialized as an object"),
    }
}
