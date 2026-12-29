//! The changed entities of a revision, each a link to its page while the stored configuration has it.

use rune::{Cursor, El, Tx, text};
use usine_rune_core::api::types::{ConfigurationEntityKey, ExistingEntityView};

use crate::commands::{
    CommandCall, OpensPage, binding_target, history_target, ids, repository_target, rule_target,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{MONO_CHIP_MAX_W, Pill};
use crate::ui::markdown::sanitize_key_segment;

/// The command that opens the page of `entity`, or `None` for a kind without a page. A label opens
/// its history in its project.
fn entity_page(entity: &ExistingEntityView) -> Option<CommandCall> {
    let name = entity.key.identifier.as_str();
    let project = entity.project.as_deref();
    Some(match entity.key.kind.as_str() {
        "settings" => ids::NAV_SETTINGS.into(),
        "project" => ids::NAV_PROJECT_SETTINGS.on(name),
        "loop" => ids::LOOP_OPEN.on(name),
        "agent" => ids::AGENT_OPEN.on(name),
        "worker" => ids::WORKER_OPEN.on(name),
        "plugin" => ids::PLUGIN_OPEN.on(name),
        "repository" => repository_target(project, name),
        "binding" => binding_target(project, name),
        "rule" => rule_target(name),
        "label" => history_target(project, "label", name),
        _ => return None,
    })
}

/// Renders `key`, an entity that revision `number` changed: a link to its page, or plain text when
/// it's not `existing`.
pub(super) fn entity_link(
    number: u64,
    key: &ConfigurationEntityKey,
    existing: Option<&ExistingEntityView>,
    theme: &UsineTheme,
) -> El {
    let label = format!("{}: {}", key.kind, key.identifier);
    let id = sanitize_key_segment(&key.as_key_string());
    let id = format!("history-entity-{number}-{id}");
    let Some(page) = existing.and_then(entity_page) else {
        return text(label.clone())
            .key(id)
            .font(theme.mono_sm())
            .color(theme.colors.text_muted)
            .truncate()
            .max_w(MONO_CHIP_MAX_W)
            .help(label);
    };
    Pill::code(label.clone())
        .ink(theme.colors.accent)
        .max_w(MONO_CHIP_MAX_W)
        .pressable()
        .build(theme)
        .key(id)
        .role("link")
        .label(format!("Open {label}"))
        .help(label)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .opens_page(page.clone())
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(page.clone(), tx);
        })
}
