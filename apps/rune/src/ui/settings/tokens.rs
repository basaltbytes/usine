//! Instance API Tokens management view (`Route::Tokens`): one-time created secret banner,
//! interactive device-token creation with scope matrix and expiry parsing, and active tokens /
//! browser sessions management with inline 3-state scope editing and two-step revocation.

mod active;
mod scopes;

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

    let refresh_btn = Button::new("Refresh")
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
        .key("tokens-refresh");

    let mut body = col()
        .key("tokens-content")
        .w_full()
        .gap(20.0)
        .child(settings_page_header(
            state,
            "API tokens",
            Some("Personal device tokens and active browser sessions."),
            Some(refresh_btn),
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
                                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigProjectView, ConfigurationView, InstanceTokenView, PermissionGrant, PermissionScope,
        TokenOperationsUpdate,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{
        build_create_token_request, build_set_token_scopes_request, parse_expiry_millis,
        parse_operations_list, view,
    };
    use crate::state::{AppState, Route, TokenOperationsEditMode};

    fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    fn host_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col()
            .w(1040.0)
            .h(1400.0)
            .child(view(state, &state.theme, &mut overlays))
    }

    #[test]
    fn token_request_and_three_state_scope_updates_serialize_strictly() {
        assert_eq!(parse_expiry_millis("  ").expect("empty"), None);
        assert!(
            parse_expiry_millis("2027-01-01")
                .expect("iso date")
                .is_some()
        );
        assert!(
            parse_expiry_millis("2027-01-01T12:30:00Z")
                .expect("rfc3339")
                .is_some()
        );
        assert!(parse_expiry_millis("not-a-date").is_err());

        assert_eq!(
            parse_operations_list("operator.overview, operator.approve  operator.overview"),
            vec![
                "operator.overview".to_owned(),
                "operator.approve".to_owned()
            ]
        );

        let grant = PermissionGrant {
            permission: "operate".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        };

        let minimal = build_create_token_request("cli", std::slice::from_ref(&grant), "", &[], "")
            .expect("minimal create");
        assert_eq!(
            serde_json::to_value(&minimal).expect("json"),
            json!({
                "name": "cli",
                "scopes": [{
                    "permission": "operate",
                    "scope": { "_tag": "Project", "project": "core" }
                }]
            })
        );

        // 3-state SetTokenScopesRequest: Keep, Clear, Replace.
        let keep = build_set_token_scopes_request(
            std::slice::from_ref(&grant),
            "operator.overview",
            TokenOperationsEditMode::Keep,
            &[],
            &[],
        );
        assert_eq!(keep.operations, TokenOperationsUpdate::Keep);
        assert!(
            !serde_json::to_string(&keep)
                .expect("keep")
                .contains("operations")
        );

        let clear = build_set_token_scopes_request(
            std::slice::from_ref(&grant),
            "operator.overview",
            TokenOperationsEditMode::Clear,
            &[],
            &[],
        );
        assert_eq!(clear.operations, TokenOperationsUpdate::Clear);
        assert_eq!(
            serde_json::to_value(&clear)
                .expect("clear")
                .get("operations"),
            Some(&serde_json::Value::Null)
        );

        let replace = build_set_token_scopes_request(
            std::slice::from_ref(&grant),
            "operator.approve, operator.retry",
            TokenOperationsEditMode::Replace,
            &[],
            &[],
        );
        assert_eq!(
            replace.operations,
            TokenOperationsUpdate::Replace(vec![
                "operator.approve".to_owned(),
                "operator.retry".to_owned(),
            ])
        );
    }

    #[test]
    fn tokens_view_renders_secret_banner_edits_scopes_and_revokes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-test"), Some(tx));
        state.route = Route::Tokens;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core".to_owned(),
                ..ConfigProjectView::default()
            }],
            ..ConfigurationView::default()
        });
        state.tokens_ui.created_secret = Some("usine_tok_secret_once_999".to_owned());
        state.tokens_ui.tokens = vec![
            InstanceTokenView {
                id: "tok-1".to_owned(),
                name: "workstation".to_owned(),
                created_at: 1_700_000_000_000,
                last_used_at: Some(1_765_000_000_000),
                kind: "device".to_owned(),
                scopes: vec![PermissionGrant {
                    permission: "read".to_owned(),
                    scope: PermissionScope::Project {
                        project: "core".to_owned(),
                    },
                }],
                operations: Some(vec!["operator.overview".to_owned()]),
                plugin_operations: Vec::new(),
                unknown_operations: Some(vec!["legacy.op".to_owned()]),
                expires_at: Some(1_900_000_000_000),
            },
            InstanceTokenView {
                id: "sess-1".to_owned(),
                name: "Firefox on macOS".to_owned(),
                created_at: 1_700_000_000_000,
                last_used_at: None,
                kind: "session".to_owned(),
                scopes: Vec::new(),
                operations: None,
                plugin_operations: Vec::new(),
                unknown_operations: None,
                expires_at: None,
            },
        ];

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("usine_tok_secret_once_999"))
        );
        assert!(texts.iter().any(|t| t.contains("Device token")));
        assert!(texts.iter().any(|t| t.contains("Browser session")));
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Access follows your role bindings"))
        );
        assert!(texts.iter().any(|t| t.contains("Unknown operations")));
        assert!(texts.iter().any(|t| t.contains("legacy.op")));
        assert!(rt.find("token-edit-btn-tok-1").is_some());
        assert!(rt.find("token-edit-btn-sess-1").is_none());

        // Dismiss created secret banner.
        rt.click("tokens-created-secret-dismiss");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tokens_ui.created_secret, None);

        // Open inline editor for device token, toggle Remove ceiling, and save.
        rt.click("token-edit-btn-tok-1");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tokens_ui.editing_id.as_deref(), Some("tok-1"));

        rt.click("token-edit-ops-mode-tok-1/segment1");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Clear
        );

        rt.click("token-edit-save-tok-1");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-1");
                assert_eq!(request.operations, TokenOperationsUpdate::Clear);
            }
            _ => panic!("expected UpdateTokenScopes"),
        }

        // Two-step revoke browser session.
        rt.click("token-revoke-sess-1-arm");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tokens_ui.confirm_revoke.as_deref(), Some("sess-1"));

        rt.click("token-revoke-sess-1-confirm");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected RevokeToken") {
            AppCommand::RevokeToken { id } => assert_eq!(id, "sess-1"),
            _ => panic!("expected RevokeToken"),
        }

        // Create a new token via scope matrix + Create button.
        rt.state.tokens_ui.create_name = TextEdit::new("deploy-bot");
        rt.state.tokens_ui.create_operations = TextEdit::new("operator.approve");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("create-scope-core-operate");
        rt.frame(1.0 / 60.0);
        rt.click("tokens-create-submit");
        rt.frame(1.0 / 60.0);

        match rx.try_recv().expect("expected CreateToken") {
            AppCommand::CreateToken(req) => {
                assert_eq!(req.name, "deploy-bot");
                assert_eq!(req.operations, Some(vec!["operator.approve".to_owned()]));
                assert_eq!(req.expires_at, None);
                assert_eq!(req.scopes.len(), 1);
            }
            _ => panic!("expected CreateToken"),
        }
    }

    #[test]
    fn tokens_non_admin_uses_own_grants_and_renders_403_callout() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-non-admin"), Some(tx));
        state.route = Route::Tokens;
        state.session_loaded = true;
        state.session_permissions = vec![PermissionGrant {
            permission: "operate".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }];
        state.tokens_ui.error = Some("HTTP 403 Forbidden".to_owned());
        state.tokens_ui.create_expires = TextEdit::new("not-valid-iso");

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(rt.find("create-own-grants").is_some());
        assert!(rt.find("create-scope-admin").is_none());
        assert!(rt.find("tokens-forbidden-error").is_some());
        assert!(texts.iter().any(|t| t.contains("Operate · core")));
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Enter an ISO date (YYYY-MM-DD)"))
        );
    }

    #[test]
    fn tokens_replace_operations_mode_persists_across_blur_and_scope_toggles() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-replace-test"), Some(tx));
        state.route = Route::Tokens;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core".to_owned(),
                ..ConfigProjectView::default()
            }],
            ..ConfigurationView::default()
        });
        state.tokens_ui.tokens = vec![InstanceTokenView {
            id: "tok-1".to_owned(),
            name: "CI runner".to_owned(),
            created_at: 1_795_000_000_000,
            last_used_at: None,
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "operate".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            }],
            operations: Some(vec!["operator.approve".to_owned()]),
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        }];

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        rt.click("token-edit-btn-tok-1");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Keep
        );

        // Select explicit Replace mode -> stays active even after losing focus and clicking a scope checkbox.
        rt.click("token-edit-ops-mode-tok-1/segment2");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Replace
        );
        rt.state.tokens_ui.edit_operations.focused = false;
        rt.state.tokens_ui.edit_operations = TextEdit::new("operator.retry, operator.cancel");
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        rt.click("edit-tok-1-scope-core-read");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Replace
        );
        assert!(
            rt.find("token-edit-ops-input-tok-1").is_some(),
            "Replace operations input must stay visible after blur and scope clicks"
        );

        rt.click("token-edit-save-tok-1");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-1");
                assert_eq!(
                    request.operations,
                    TokenOperationsUpdate::Replace(vec![
                        "operator.retry".to_owned(),
                        "operator.cancel".to_owned(),
                    ])
                );
            }
            _ => panic!("expected UpdateTokenScopes"),
        }
    }

    /// Catches a failed read of the operations that looks as if no plugin had any.
    #[test]
    fn a_failed_read_of_plugin_operations_shows_its_error_and_can_be_tried_again() {
        use usine_rune_core::api::types::PluginOperationView;
        use usine_rune_core::commands::BackendEvent;

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-unread"), Some(tx));
        state.route = Route::Tokens;
        state.tokens_ui.create_plugin_operations = vec!["source.poll".to_owned()];
        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        let answer = |rt: &mut Runtime<AppState>, result| {
            let event = BackendEvent::PluginOperationsLoaded(result);
            rt.update(|s, tx| s.apply_backend_event(event, tx));
            rt.frame(1.0 / 60.0);
            rt.settle_all();
            rt.frame(1.0 / 60.0);
        };
        let shows = |rt: &Runtime<AppState>, words: &str| {
            collect_texts(rt).iter().any(|text| text.contains(words))
        };

        rt.frame(0.0);
        answer(&mut rt, Err("The database is locked".to_owned()));
        assert!(shows(&rt, "The database is locked"));
        assert!(!shows(&rt, "No loaded plugin declares this operation."));

        rt.click("create-plugin-ops-retry");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::LoadPluginOperations)
        ));
        rt.click("create-plugin-ops-retry");
        rt.frame(1.0 / 60.0);
        assert!(rx.try_recv().is_err(), "one read at a time");

        let operation = PluginOperationView {
            name: "source.poll".to_owned(),
            label: "Poll source now".to_owned(),
            ..PluginOperationView::default()
        };
        answer(&mut rt, Ok(vec![operation]));
        assert!(!shows(&rt, "The database is locked"));
        assert!(rt.find("create-plugin-op-source.poll").is_some());
    }

    #[test]
    fn tokens_plugin_operations_display_create_and_edit_serialize_strictly() {
        use usine_rune_core::api::types::PluginOperationView;

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-plugin-ops"), Some(tx));
        state.route = Route::Tokens;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.plugin_operations = vec![
            PluginOperationView {
                name: "source.poll".to_owned(),
                plugin: "source-sync".to_owned(),
                label: "Poll source now".to_owned(),
                permission: "operate".to_owned(),
                scope: "repository".to_owned(),
                confirm: false,
                parameters: serde_json::Map::new(),
            },
            PluginOperationView {
                name: "tracker.sync".to_owned(),
                plugin: "issue-tracker".to_owned(),
                label: "Sync tracker".to_owned(),
                permission: "maintain".to_owned(),
                scope: "instance".to_owned(),
                confirm: true,
                parameters: serde_json::Map::new(),
            },
        ];
        state.tokens_ui.tokens = vec![InstanceTokenView {
            id: "tok-ops".to_owned(),
            name: "automation-bot".to_owned(),
            created_at: 1_795_000_000_000,
            last_used_at: None,
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "admin".to_owned(),
                scope: PermissionScope::Instance,
            }],
            operations: None,
            plugin_operations: vec!["source.poll".to_owned(), "legacy.unloaded".to_owned()],
            unknown_operations: None,
            expires_at: None,
        }];

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        // Token row displays plugin operation badges for loaded & unloaded ops.
        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t == "Poll source now (source.poll)"));
        assert!(texts.iter().any(|t| t == "legacy.unloaded (unloaded)"));

        // Create token with selected plugin operation serializes pluginOperations.
        rt.state.tokens_ui.create_name = TextEdit::new("agent-helper");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("create-plugin-op-source.poll");
        rt.frame(1.0 / 60.0);
        rt.click("tokens-create-submit");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected CreateToken") {
            AppCommand::CreateToken(req) => {
                assert_eq!(req.name, "agent-helper");
                assert_eq!(req.plugin_operations, Some(vec!["source.poll".to_owned()]));
                let wire = serde_json::to_value(&req).expect("serialize");
                assert_eq!(wire["pluginOperations"], json!(["source.poll"]));
            }
            other => panic!("expected CreateToken, got {other:?}"),
        }

        // Open Edit scopes: saving without changing pluginOperations omits pluginOperations (None).
        rt.click("token-edit-btn-tok-ops");
        rt.frame(1.0 / 60.0);
        rt.click("token-edit-save-tok-ops");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-ops");
                assert_eq!(request.plugin_operations, None);
                let wire = serde_json::to_string(&request).expect("serialize");
                assert!(!wire.contains("pluginOperations"));
            }
            other => panic!("expected UpdateTokenScopes, got {other:?}"),
        }

        // Simulate save completion, toggle a loaded op on and unloaded op off -> sends updated list.
        rt.state.tokens_ui.updating = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-tracker.sync");
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-legacy.unloaded");
        rt.frame(1.0 / 60.0);
        rt.click("token-edit-save-tok-ops");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-ops");
                assert_eq!(
                    request.plugin_operations,
                    Some(vec!["source.poll".to_owned(), "tracker.sync".to_owned()])
                );
                let wire = serde_json::to_value(&request).expect("serialize");
                assert_eq!(
                    wire["pluginOperations"],
                    json!(["source.poll", "tracker.sync"])
                );
            }
            other => panic!("expected UpdateTokenScopes, got {other:?}"),
        }

        // Uncheck every plugin operation -> serializes explicit empty array to clear stored ops.
        rt.state.tokens_ui.updating = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-source.poll");
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-tracker.sync");
        rt.frame(1.0 / 60.0);
        rt.click("token-edit-save-tok-ops");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-ops");
                assert_eq!(request.plugin_operations, Some(Vec::new()));
                let wire = serde_json::to_value(&request).expect("serialize");
                assert_eq!(wire["pluginOperations"], json!([]));
            }
            other => panic!("expected UpdateTokenScopes, got {other:?}"),
        }
    }
}
