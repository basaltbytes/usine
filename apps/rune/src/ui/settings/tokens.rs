//! Instance API Tokens management view (`Route::Tokens`): one-time created secret banner,
//! interactive device-token creation with scope matrix and expiry parsing, and active tokens /
//! browser sessions management with inline 3-state scope editing and two-step revocation.

mod active;
mod scopes;
#[cfg(test)]
mod tests;

use crate::state::{AppState, TokenOperationsEditMode};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{Callout, surface_card};
use crate::ui::settings::editor::{
    field_block, field_divider, settings_card, settings_page, settings_page_header,
};
use active::active_tokens_card;
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use rune::{El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use scopes::{plugin_operations_selector_el, scope_matrix_el};
use usine_rune_core::api::types::{
    CreateTokenRequest, PermissionGrant, SetTokenScopesRequest, TokenOperationsUpdate,
};
use usine_rune_core::commands::AppCommand;

// ---------------------------------------------------------------------------
// Pure Helpers: Operations List, Expiry Parsing, Strict Request Builders
// ---------------------------------------------------------------------------

/// Splits comma- or whitespace-separated operation IDs (e.g. `operator.overview, operator.approve`).
pub(crate) fn parse_operations_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split(|c: char| c == ',' || c.is_whitespace()) {
        let trimmed = part.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

/// Parses an optional ISO date (`YYYY-MM-DD`) or RFC-3339 / ISO date-time string into epoch
/// milliseconds (`UTC` when no offset is supplied). Blank input returns `Ok(None)`.
pub(crate) fn parse_expiry_millis(raw: &str) -> Result<Option<i64>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(Some(dt.timestamp_millis()));
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Ok(Some(ndt.and_utc().timestamp_millis()));
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
        && let Some(ndt) = date.and_hms_opt(0, 0, 0)
    {
        return Ok(Some(ndt.and_utc().timestamp_millis()));
    }
    Err("Enter an ISO date (YYYY-MM-DD) or timestamp (YYYY-MM-DDTHH:MMZ).".to_owned())
}

/// Builds a strict `CreateTokenRequest`, omitting empty `operations`, `plugin_operations`, and `expires_at`.
pub(crate) fn build_create_token_request(
    name: &str,
    scopes: &[PermissionGrant],
    operations_raw: &str,
    plugin_operations: &[String],
    expires_raw: &str,
) -> Result<CreateTokenRequest, String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err("Token name is required.".to_owned());
    }
    if trimmed_name.chars().count() > 100 {
        return Err("Token name must be at most 100 characters.".to_owned());
    }
    let expires_at = parse_expiry_millis(expires_raw)?;
    let ops = parse_operations_list(operations_raw);
    let operations = (!ops.is_empty()).then_some(ops);
    let plugin_ops = (!plugin_operations.is_empty()).then(|| plugin_operations.to_vec());
    Ok(CreateTokenRequest {
        name: trimmed_name.to_owned(),
        scopes: scopes.to_vec(),
        operations,
        plugin_operations: plugin_ops,
        expires_at,
    })
}

/// Builds a strict 3-state `SetTokenScopesRequest` (`Keep` | `Clear` | `Replace`) and includes
/// `plugin_operations` only when the selection differs from `initial_plugin_operations`.
pub(crate) fn build_set_token_scopes_request(
    scopes: &[PermissionGrant],
    operations_text: &str,
    mode: TokenOperationsEditMode,
    plugin_operations: &[String],
    initial_plugin_operations: &[String],
) -> SetTokenScopesRequest {
    let operations = match mode {
        TokenOperationsEditMode::Keep => TokenOperationsUpdate::Keep,
        TokenOperationsEditMode::Clear => TokenOperationsUpdate::Clear,
        TokenOperationsEditMode::Replace => {
            let parsed = parse_operations_list(operations_text);
            if parsed.is_empty() {
                TokenOperationsUpdate::Clear
            } else {
                TokenOperationsUpdate::Replace(parsed)
            }
        }
    };
    let plugin_ops =
        (plugin_operations != initial_plugin_operations).then(|| plugin_operations.to_vec());
    SetTokenScopesRequest {
        scopes: scopes.to_vec(),
        operations,
        plugin_operations: plugin_ops,
    }
}

fn format_epoch_date(epoch_ms: i64, deterministic: bool) -> String {
    let Some(utc) = Utc.timestamp_millis_opt(epoch_ms).single() else {
        return "—".to_owned();
    };
    if deterministic {
        utc.format("%Y-%m-%d").to_string()
    } else {
        utc.with_timezone(&Local).format("%Y-%m-%d").to_string()
    }
}

fn format_epoch_datetime(epoch_ms: i64, deterministic: bool) -> String {
    let Some(utc) = Utc.timestamp_millis_opt(epoch_ms).single() else {
        return "—".to_owned();
    };
    if deterministic {
        utc.format("%Y-%m-%d %H:%M UTC").to_string()
    } else {
        utc.with_timezone(&Local)
            .format("%Y-%m-%d %H:%M")
            .to_string()
    }
}

fn is_forbidden_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("403") || lower.contains("forbidden") || lower.contains("access denied")
}

// ---------------------------------------------------------------------------
// Entrypoint View
// ---------------------------------------------------------------------------

/// Renders `Route::Tokens`.
pub fn view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    let ui = &state.tokens_ui;

    // Without access to Overview, the page has no toolbar to refresh it from.
    let refresh_btn = (!state.can_read_overview()).then(|| {
        Button::new("Refresh")
            .icon(&icons::REFRESH)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Regular)
            .disabled(ui.loading)
            .on_press(|s: &mut AppState| {
                s.tokens_ui.loading = true;
                s.tokens_ui.error = None;
                s.send(AppCommand::LoadTokens);
                s.send(AppCommand::LoadPluginOperations);
            })
            .build(&theme.kit)
            .key("tokens-refresh")
    });

    let mut body = col()
        .key("tokens-content")
        .w_full()
        .gap(20.0)
        .child(settings_page_header(
            state,
            "API tokens",
            Some("Personal device tokens and active browser sessions."),
            refresh_btn,
            theme,
        ));

    if let Some(secret) = &ui.created_secret {
        body = body.child(created_secret_banner(secret, theme));
    }

    body = body
        .child(create_token_card(state, theme))
        .child(active_tokens_card(state, theme));

    settings_page(state, "tokens-scroll", body, theme)
}

// ---------------------------------------------------------------------------
// One-time Created Secret Banner
// ---------------------------------------------------------------------------

fn created_secret_banner(secret: &str, theme: &UsineTheme) -> El {
    let copy_secret = secret.to_owned();
    col()
        .key("tokens-created-secret-banner")
        .role("status")
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_succeeded.alpha(0.08))
        .border(1.0, tone_border(theme.colors.run_succeeded))
        .child(
            row()
                .w_full()
                .justify_between()
                .center_y()
                .flex_wrap()
                .gap(8.0)
                .child(
                    row()
                        .grow(1.0)
                        .shrink()
                        .min_w(200.0)
                        .gap(8.0)
                        .center_y()
                        .child(
                            icon(&icons::GREEN_CHECK, 16.0)
                                .color(theme.colors.run_succeeded)
                                .shrink_by(0.0),
                        )
                        .child(
                            text("Copy this token now — you will not be able to read it again.")
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.ink(theme.colors.run_succeeded))
                                .wrap()
                                .grow(1.0)
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .shrink_by(0.0)
                        .flex_wrap()
                        .child(
                            Button::new("Copy token")
                                .icon(&icons::COPY)
                                .variant(ButtonVariant::Contrast)
                                .control_size(ControlSize::Regular)
                                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                                    tx.copy(copy_secret.clone());
                                    s.push_toast("Copied API token to clipboard", false);
                                })
                                .build(&theme.kit)
                                .key("tokens-created-secret-copy"),
                        )
                        .child(
                            Button::new("Dismiss")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Regular)
                                .on_press(|s: &mut AppState| {
                                    s.tokens_ui.created_secret = None;
                                })
                                .build(&theme.kit)
                                .key("tokens-created-secret-dismiss"),
                        ),
                ),
        )
        .child(
            surface_card(col(), theme)
                .w_full()
                .px(12.0)
                .py(8.0)
                .border(1.0, tone_border(theme.colors.run_succeeded))
                .child(
                    text(secret.to_owned())
                        .font(theme.mono_table())
                        .color(theme.colors.text)
                        .wrap(),
                ),
        )
}

// ---------------------------------------------------------------------------
// Create Token Card
// ---------------------------------------------------------------------------

fn dispatch_create_token(state: &mut AppState) {
    if state.tokens_ui.creating {
        return;
    }
    match build_create_token_request(
        &state.tokens_ui.create_name.text,
        &state.tokens_ui.create_scopes,
        &state.tokens_ui.create_operations.text,
        &state.tokens_ui.create_plugin_operations,
        &state.tokens_ui.create_expires.text,
    ) {
        Ok(request) => {
            state.tokens_ui.creating = true;
            state.tokens_ui.create_error = None;
            state.send(AppCommand::CreateToken(request));
        }
        Err(msg) => {
            state.tokens_ui.create_error = Some(msg);
        }
    }
}

fn create_token_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.tokens_ui;
    let name_trimmed = ui.create_name.text.trim();
    let name_too_long = name_trimmed.chars().count() > 100;
    let expiry_parse = parse_expiry_millis(&ui.create_expires.text);
    let expiry_err = expiry_parse.as_ref().err().map(String::as_str);
    let can_create =
        !ui.creating && !name_trimmed.is_empty() && !name_too_long && expiry_err.is_none();

    let name_input = TextInput::new(&ui.create_name)
        .placeholder("e.g. workstation-cli")
        .label("Token name")
        .width(None)
        .invalid(name_too_long)
        .read_only(ui.creating)
        .on_edit(|s: &mut AppState| &mut s.tokens_ui.create_name)
        .on_change(|s: &mut AppState, _| {
            s.tokens_ui.create_error = None;
        })
        .build(&theme.kit)
        .key("tokens-create-name-input");

    let ops_input = TextInput::new(&ui.create_operations)
        .placeholder("operator.overview, operator.approve")
        .label("Operations ceiling (optional)")
        .width(None)
        .read_only(ui.creating)
        .on_edit(|s: &mut AppState| &mut s.tokens_ui.create_operations)
        .on_change(|s: &mut AppState, _| {
            s.tokens_ui.create_error = None;
        })
        .build(&theme.kit)
        .key("tokens-create-operations-input");

    let expires_input = TextInput::new(&ui.create_expires)
        .placeholder("2027-01-01 or 2027-01-01T00:00Z")
        .label("Expires (optional)")
        .width(None)
        .invalid(expiry_err.is_some())
        .read_only(ui.creating)
        .on_edit(|s: &mut AppState| &mut s.tokens_ui.create_expires)
        .on_change(|s: &mut AppState, _| {
            s.tokens_ui.create_error = None;
        })
        .build(&theme.kit)
        .key("tokens-create-expires-input");

    let mut form_body = col()
        .key("tokens-create-form")
        .w_full()
        .gap(12.0)
        .child(field_block(
            "Token name",
            Some("Max 100 chars"),
            name_too_long.then_some("Token name must be at most 100 characters."),
            name_input,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Scopes",
            Some("Choose the maximum permissions this device token can exercise."),
            None,
            scope_matrix_el(
                state,
                "create",
                &ui.create_scopes,
                ui.creating,
                false,
                theme,
            ),
            theme,
        ))
        .child(field_divider(theme))
        .child(
            row()
                .w_full()
                .gap(12.0)
                .flex_wrap()
                .child(col().grow(1.4).shrink().min_w(260.0).child(field_block(
                    "Operations ceiling (optional)",
                    Some("Comma- or space-separated IDs"),
                    None,
                    ops_input,
                    theme,
                )))
                .child(col().grow(1.0).shrink().min_w(220.0).child(field_block(
                    "Expires (optional)",
                    Some("ISO-8601 / RFC-3339 (blank = never)"),
                    expiry_err,
                    expires_input,
                    theme,
                ))),
        );

    if let Some(plugin_ops_el) = plugin_operations_selector_el(
        state,
        "create",
        &ui.create_plugin_operations,
        ui.creating,
        false,
        theme,
    ) {
        form_body = form_body
            .child(field_divider(theme))
            .child(field_block(
                "Plugin operations",
                Some("Operations of loaded plugins that this token may call. Each call also needs the operation's permission."),
                None,
                plugin_ops_el,
                theme,
            ));
    }

    if let Some(err) = &ui.create_error {
        form_body = form_body.child(
            Callout::danger()
                .role("alert")
                .title("Could not create token")
                .description(err.clone())
                .build(&theme.kit)
                .key("tokens-create-error"),
        );
    }

    form_body = form_body.child(
        row().w_full().child(
            Button::new(if ui.creating {
                "Creating…"
            } else {
                "Create token"
            })
            .icon(&icons::KEY)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .disabled(!can_create)
            .on_press(dispatch_create_token)
            .build(&theme.kit)
            .key("tokens-create-submit"),
        ),
    );

    settings_card("Create token", None, None, form_body, theme)
}
