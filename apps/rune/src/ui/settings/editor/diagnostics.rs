//! Quarantine banners and structured configuration write error / conflict diagnostics.

use rune::{El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, ScrollBar};
use usine_rune_core::api::types::{ConfigFileError, ReloadPreflightCause};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::shell::reload_entity_from_latest;
use super::{format_agent_markdown, status_pill, unified_diff_view};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::markdown::sanitize_key_segment;

fn stage_label(stage: &str) -> &str {
    match stage {
        "read" => "Could not read the file",
        "yaml" => "Frontmatter is not valid YAML",
        "frontmatter" => "Frontmatter block missing or not closed",
        "schema" => "Invalid file name or field value",
        "expression" => "Invalid expression",
        "reference" => "Unknown agent, repository, or tag",
        _ => "Configuration error",
    }
}

pub(super) fn render_quarantine_banner(error: &ConfigFileError, theme: &UsineTheme) -> El {
    let mut inner = col()
        .key("entity-quarantine-banner")
        .role("alert")
        .w_full()
        .padding(16.0)
        .gap(6.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.warning.alpha(0.10))
        .border(1.0, tone_border(theme.colors.warning))
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(icon(&icons::ALERT, 15.0).color(theme.colors.warning))
                .child(
                    text("Quarantined configuration")
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.warning),
                ),
        );

    if !error.file.is_empty() {
        inner = inner.child(
            text(error.file.clone())
                .font(theme.mono_sm())
                .color(theme.colors.subtext1)
                .wrap(),
        );
    }

    inner = inner
        .child(
            text(stage_label(&error.stage))
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.warning)
                .wrap(),
        )
        .child(
            text(error.display_message().to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap(),
        );
    if let Some(expression) = &error.expression {
        inner = inner.child(
            text(expression.clone())
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .wrap_anywhere(),
        );
    }
    inner
}

/// Renders structured error / conflict diagnostics for a [`ConfigurationWriteError`].
pub fn render_write_error_banner(
    state: &AppState,
    kind: &str,
    identifier: &str,
    err: &ConfigurationWriteError,
    theme: &UsineTheme,
) -> El {
    let safe_id = sanitize_key_segment(&format!("{kind}-{identifier}"));
    match err {
        ConfigurationWriteError::StaleRevision {
            expected, current, ..
        } => {
            if state.entity_editor.creating {
                let k = kind.to_owned();
                let id = identifier.to_owned();
                return col()
                    .key(format!("entity-conflict-card-{safe_id}"))
                    .role("alert")
                    .w_full()
                    .padding(16.0)
                    .gap(12.0)
                    .radius(theme.kit.radius.md)
                    .fill(theme.colors.warning.alpha(0.08))
                    .border(1.0, tone_border(theme.colors.warning))
                    .child(
                        row()
                            .w_full()
                            .justify_between()
                            .center_y()
                            .flex_wrap()
                            .gap(8.0)
                            .child(
                                row()
                                    .gap(8.0)
                                    .center_y()
                                    .child(icon(&icons::ALERT, 15.0).color(theme.colors.warning))
                                    .child(
                                        text(format!(
                                            "Configuration changed while creating (rev #{expected} -> #{current})"
                                        ))
                                        .font(theme.kit.ty.ui_medium)
                                        .color(theme.colors.warning),
                                    ),
                            )
                            .child(
                                Button::new(if state.entity_editor.create_probing {
                                    "Refreshing…"
                                } else {
                                    "Refresh head & retry"
                                })
                                .icon(&icons::REFRESH)
                                .variant(ButtonVariant::Outline)
                                .control_size(ControlSize::Regular)
                                .disabled(
                                    state.entity_editor.saving
                                        || state.entity_editor.create_probing,
                                )
                                .on_press(move |s: &mut AppState| {
                                    s.entity_editor.create_probing = true;
                                    s.entity_editor.create_probe_error = None;
                                    s.send(AppCommand::ProbeConfigurationEntity {
                                        kind: k.clone(),
                                        identifier: id.clone(),
                                    });
                                })
                                .build(&theme.kit)
                                .key(format!("entity-create-conflict-refresh-{safe_id}")),
                            ),
                    )
                    .child(
                        text("Another configuration change landed before this create completed. Refresh the head revision to confirm the name is still available, then click Create again.")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext1)
                            .wrap(),
                    );
            }

            let mut card = col()
                .key(format!("entity-conflict-card-{safe_id}"))
                .role("alert")
                .w_full()
                .padding(16.0)
                .gap(12.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.warning.alpha(0.08))
                .border(1.0, tone_border(theme.colors.warning))
                .child(
                    row()
                        .key(format!("entity-conflict-header-{safe_id}"))
                        .w_full()
                        .justify_between()
                        .center_y()
                        .flex_wrap()
                        .gap(8.0)
                        .child(
                            row()
                                .gap(8.0)
                                .center_y()
                                .child(icon(&icons::ALERT, 15.0).color(theme.colors.warning))
                                .child(
                                    text(format!(
                                        "Changed since you opened it (rev #{expected} -> #{current})"
                                    ))
                                    .font(theme.kit.ty.ui_medium)
                                    .color(theme.colors.warning),
                                ),
                        )
                        .child({
                            let k = kind.to_owned();
                            let id = identifier.to_owned();
                            Button::new("Reload latest")
                                .icon(&icons::REFRESH)
                                .variant(ButtonVariant::Outline)
                                .control_size(ControlSize::Regular)
                                .disabled(state.entity_editor.saving)
                                .on_press(move |s: &mut AppState| {
                                    reload_entity_from_latest(s, &k, &id);
                                })
                                .build(&theme.kit)
                                .key(format!("entity-conflict-reload-{safe_id}"))
                        }),
                );

            if state.entity_editor.conflict_deleted {
                card = card.child(
                    text("Deleted on server. Reload latest to clear the stale revision; your unsaved draft is preserved below.")
                        .key(format!("entity-conflict-deleted-{safe_id}"))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .wrap(),
                );
            } else if let Some(latest) = &state.entity_editor.conflict_latest {
                let before_text = state
                    .entity_editor
                    .entity
                    .as_ref()
                    .map_or("", |e| e.text.as_str());
                card = card.child(unified_diff_view(
                    &format!("entity-conflict-diff-{safe_id}"),
                    &format!(
                        "{kind}:{identifier} (rev #{expected} -> #{})",
                        latest.number
                    ),
                    before_text,
                    &latest.text,
                    theme,
                ));
            } else {
                card = card.child(
                    text("Loading the newer server revision for comparison…")
                        .key(format!("entity-conflict-loading-{safe_id}"))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                );
            }

            let unsaved = if state.entity_editor.text_mode {
                state.entity_editor.source_input.text.clone()
            } else if !state.entity_editor.form_value.is_null() {
                if kind == "agent" {
                    format_agent_markdown(&state.entity_editor.form_value)
                } else {
                    serde_json::to_string_pretty(&state.entity_editor.form_value)
                        .unwrap_or_default()
                }
            } else {
                String::new()
            };
            if !unsaved.is_empty() {
                let copy_draft = unsaved.clone();
                card = card.child(
                    col()
                        .key(format!("entity-conflict-unsaved-{safe_id}"))
                        .w_full()
                        .gap(6.0)
                        .child(
                            row()
                                .w_full()
                                .justify_between()
                                .center_y()
                                .child(
                                    text("Your unsaved draft (read-only)")
                                        .font(theme.kit.ty.small_medium)
                                        .color(theme.colors.subtext1),
                                )
                                .child(
                                    Button::new("Copy draft")
                                        .icon(&icons::COPY)
                                        .variant(ButtonVariant::GhostMuted)
                                        .control_size(ControlSize::Small)
                                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                                            tx.copy(copy_draft.clone());
                                            s.push_toast(
                                                "Copied unsaved draft to clipboard",
                                                false,
                                            );
                                        })
                                        .build(&theme.kit)
                                        .key(format!("entity-conflict-copy-draft-{safe_id}")),
                                ),
                        )
                        .child(
                            col()
                                .w_full()
                                .max_h(160.0)
                                .padding(8.0)
                                .radius(theme.kit.radius.sm)
                                .fill(theme.colors.crust.alpha(0.75))
                                .border(1.0, theme.colors.border_subtle)
                                .scroll_xy()
                                .child(
                                    text(unsaved)
                                        .font(theme.mono_table())
                                        .color(theme.colors.subtext1),
                                )
                                .scroll_bar_styled(theme.scroll_bar()),
                        ),
                );
            }

            card
        }
        ConfigurationWriteError::ConfigurationInvalid { message, problems } => {
            let heading = if message.trim().is_empty() {
                "Configuration validation failed"
            } else {
                message.as_str()
            };
            let mut card = col()
                .key(format!("entity-invalid-card-{safe_id}"))
                .role("alert")
                .w_full()
                .padding(16.0)
                .gap(12.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.run_failed.alpha(0.09))
                .border(1.0, tone_border(theme.colors.run_failed))
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(icon(&icons::ALERT, 15.0).color(theme.colors.run_failed))
                        .child(
                            text(heading.to_owned())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.run_failed)
                                .wrap(),
                        ),
                );

            for (idx, problem) in problems.iter().enumerate() {
                let path_parts = problem.path_strings();
                let full_path = if path_parts.is_empty() {
                    problem.entity.as_key_string()
                } else {
                    format!(
                        "{}.{}",
                        problem.entity.as_key_string(),
                        path_parts.join(".")
                    )
                };
                card = card.child(
                    row()
                        .key(format!("entity-invalid-problem-{safe_id}-{idx}"))
                        .w_full()
                        .gap(8.0)
                        .items_start()
                        .flex_wrap()
                        .child(
                            row()
                                .px(6.0)
                                .py(2.0)
                                .radius(theme.kit.radius.xs)
                                .fill(theme.colors.crust.alpha(0.70))
                                .child(
                                    text(full_path)
                                        .font(theme.mono_sm())
                                        .color(theme.colors.run_failed),
                                ),
                        )
                        .child(
                            text(problem.message.clone())
                                .font(theme.kit.ty.small)
                                .color(theme.colors.text)
                                .wrap(),
                        ),
                );
            }

            card
        }
        ConfigurationWriteError::RestartRequired {
            message,
            blocks,
            fields,
        } => {
            let mut targets = Vec::new();
            if !blocks.is_empty() {
                targets.push(format!("blocks: {}", blocks.join(", ")));
            }
            if !fields.is_empty() {
                targets.push(format!("fields: {}", fields.join(", ")));
            }
            let detail = if targets.is_empty() {
                message.clone()
            } else {
                format!(
                    "Restart the server to apply changes ({})",
                    targets.join(" · ")
                )
            };
            col()
                .key(format!("entity-restart-card-{safe_id}"))
                .role("alert")
                .w_full()
                .padding(16.0)
                .gap(6.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.warning.alpha(0.09))
                .border(1.0, tone_border(theme.colors.warning))
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(icon(&icons::ALERT, 15.0).color(theme.colors.warning))
                        .child(
                            text("Server restart required")
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.warning),
                        ),
                )
                .child(
                    text(detail)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .wrap(),
                )
        }
        ConfigurationWriteError::ReloadPreflight {
            message,
            agents,
            workers,
            cause,
        } => {
            let mut card = col()
                .key(format!("entity-preflight-card-{safe_id}"))
                .role("alert")
                .w_full()
                .padding(16.0)
                .gap(12.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.run_failed.alpha(0.09))
                .border(1.0, tone_border(theme.colors.run_failed))
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(icon(&icons::ALERT, 15.0).color(theme.colors.run_failed))
                        .child(
                            text("Preflight check refused this change")
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.run_failed),
                        ),
                )
                .child(
                    text(message.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .wrap(),
                );

            if !agents.is_empty() || !workers.is_empty() {
                let mut pills = row().w_full().gap(6.0).flex_wrap().center_y();
                for agent in agents {
                    pills = pills.child(status_pill(
                        &format!("agent: {agent}"),
                        theme.colors.mauve,
                        theme,
                    ));
                }
                for worker in workers {
                    pills = pills.child(status_pill(
                        &format!("worker: {worker}"),
                        theme.colors.run_waiting,
                        theme,
                    ));
                }
                card = card.child(pills);
            }

            let cause_line = match cause {
                ReloadPreflightCause::WorkerCapabilityError {
                    worker,
                    capability,
                    message: msg,
                } => Some(format!("Worker {worker} ({capability}): {msg}")),
                ReloadPreflightCause::ExecutorOperationError {
                    operation,
                    message: msg,
                } => Some(format!("{operation}: {msg}")),
                ReloadPreflightCause::CredentialUnavailableError {
                    repository,
                    message: msg,
                } => Some(format!("Repository {repository}: {msg}")),
                ReloadPreflightCause::Unknown => cause.message().map(ToOwned::to_owned),
            };
            if let Some(detail) = cause_line {
                card = card.child(
                    text(detail)
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1)
                        .wrap(),
                );
            }
            card
        }
        ConfigurationWriteError::FactoryConfig {
            message,
            file,
            stage,
        } => col()
            .key(format!("entity-factory-err-{safe_id}"))
            .role("alert")
            .w_full()
            .padding(16.0)
            .gap(6.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.run_failed.alpha(0.09))
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(
                text(stage_label(stage))
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.run_failed),
            )
            .child(
                text(file.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
            )
            .child(
                text(message.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text)
                    .wrap(),
            ),
        ConfigurationWriteError::ConfigurationRevertBlocked { message, entities } => {
            let mut card = col()
                .key(format!("entity-revert-blocked-{safe_id}"))
                .role("alert")
                .w_full()
                .padding(16.0)
                .gap(12.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.run_failed.alpha(0.09))
                .border(1.0, tone_border(theme.colors.run_failed))
                .child(
                    text(message.clone())
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.run_failed)
                        .wrap(),
                );
            if !entities.is_empty() {
                let mut pills = row().w_full().gap(6.0).flex_wrap();
                for entity in entities {
                    pills = pills.child(status_pill(
                        &entity.as_key_string(),
                        theme.colors.run_failed,
                        theme,
                    ));
                }
                card = card.child(pills);
            }
            card
        }
        ConfigurationWriteError::Other { message, .. } => Callout::danger()
            .role("alert")
            .title("Could not save configuration")
            .description(message.clone())
            .build(&theme.kit)
            .key(format!("entity-other-err-{safe_id}")),
    }
}

#[cfg(test)]
mod tests {
    use super::stage_label;

    #[test]
    fn file_errors_explain_every_server_stage() {
        for (stage, label) in [
            ("read", "Could not read the file"),
            ("yaml", "Frontmatter is not valid YAML"),
            ("frontmatter", "Frontmatter block missing or not closed"),
            ("schema", "Invalid file name or field value"),
            ("expression", "Invalid expression"),
            ("reference", "Unknown agent, repository, or tag"),
        ] {
            assert_eq!(stage_label(stage), label);
        }
    }
}
