//! Multi-connection manager modal, remote browser sign-in panel (`#1645`), and API version gate
//! views (`#1633` / `#1634`).

mod instance_upgrade;
mod manager;

use std::path::PathBuf;

use chrono::{Local, TimeZone, Utc};
use rune::{Color, El, FileDialogOptions, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};

use usine_rune_core::commands::{AppCommand, BrowserAuthState, TokenView};
use usine_rune_core::config::{SavedConnection, normalize_origin};
use usine_rune_core::version_gate::{CLIENT_VERSION, VersionGateState};

use crate::commands::ids;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{
    Callout, gate_card, gate_header, gate_screen, gate_target_row, nested_standard_card,
    open_external_url, panel_card, surface_card, usine_mark_running_el,
};

use manager::device_token_card;
pub use manager::mount_connections_modal;
pub(crate) use manager::submit_add_remote;

/// Returns `true` when the active session or selected connection targets a remote instance.
pub fn is_remote_connection(state: &AppState) -> bool {
    state.server.remote_origin.is_some()
        || active_saved_connection(state).is_some_and(SavedConnection::is_remote)
}

/// Whether the Connections dialog offers to sign this device out of the open instance.
pub(crate) fn signs_out(state: &AppState) -> bool {
    is_remote_connection(state) && !state.signed_out && state.current_device_token.is_some()
}

/// Formats an optional Unix-millisecond token expiry timestamp cleanly (`"No expiry"` when absent).
pub fn format_token_expiry(expires_at: Option<i64>, deterministic: bool) -> String {
    let Some(utc) = expires_at.and_then(|ms| Utc.timestamp_millis_opt(ms).single()) else {
        return "No expiry".to_owned();
    };
    if deterministic {
        utc.format("%Y-%m-%d %H:%M UTC").to_string()
    } else {
        utc.with_timezone(&Local)
            .format("%Y-%m-%d %H:%M")
            .to_string()
    }
}

/// Renders a compact remote device token summary row (used in remote sign-out confirmation).
pub fn device_token_metadata_row(tok: &TokenView, state: &AppState, theme: &UsineTheme) -> El {
    device_token_card(tok, state, None, None, theme)
}

/// Full-screen blocking view shown whenever [`VersionGateState::blocks_connection`] is true.
///
/// Users can update an older app or switch to another connection.
pub fn version_gate_view(state: &AppState, theme: &UsineTheme) -> El {
    let headline = state.version_gate.headline().unwrap_or("Version mismatch");
    let summary = state.version_gate.summary();
    let (client_ver, server_ver) = version_gate_values(&state.version_gate);

    let is_remote = is_remote_connection(state);
    let target_label = if is_remote { "Remote" } else { "Folder" };
    let channel_hint = state
        .version_gate
        .channel_mismatch_hint(state.updater.active_channel);
    let (client_color, server_color) = if state.version_gate.requires_app_update() {
        (theme.ink(theme.colors.run_failed), theme.colors.text)
    } else if state.version_gate.requires_instance_upgrade() {
        (theme.colors.text, theme.ink(theme.colors.run_failed))
    } else {
        (theme.colors.text, theme.colors.text)
    };

    let header = Callout::danger()
        .role("alert")
        .child(
            text(headline)
                .font(theme.heading_xl())
                .role("heading")
                .color(theme.colors.text),
        )
        .child(
            text(summary)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .wrap()
                .w_full(),
        )
        .build(&theme.kit);

    let details = surface_card(col(), theme)
        .key("version-gate-details")
        .w_full()
        .child(detail_kv_row(
            "version-gate-client-pill",
            "App",
            client_ver,
            client_color,
            theme,
        ))
        .child(el().w_full().h(1.0).fill(theme.colors.border_subtle))
        .child(detail_kv_row(
            "version-gate-server-pill",
            "Instance",
            server_ver,
            server_color,
            theme,
        ))
        .child(el().w_full().h(1.0).fill(theme.colors.border_subtle))
        .child(detail_kv_row(
            "version-gate-target-row",
            target_label,
            active_target_label(state),
            theme.colors.text_muted,
            theme,
        ));

    let update_action = crate::ui::updates::version_gate_update_action(state, channel_hint, theme);
    let upgrade_variant = if update_action.is_some() {
        ButtonVariant::Neutral
    } else {
        ButtonVariant::Contrast
    };
    let upgrade = instance_upgrade::parts(state, upgrade_variant, theme);
    let has_primary_action = update_action.is_some() || upgrade.button.is_some();
    let mut actions = row().w_full().gap(8.0).center_y().flex_wrap();
    for btn in [update_action, upgrade.button].into_iter().flatten() {
        actions = actions.child(btn);
    }
    let check_again_btn = Button::new("Check again")
        .icon(&icons::REFRESH)
        .variant(if has_primary_action {
            ButtonVariant::GhostMuted
        } else {
            ButtonVariant::Contrast
        })
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState| s.send(AppCommand::RetryServer))
        .build(&theme.kit)
        .key("version-gate-check-again-btn");
    let switch_btn = open_connections_button(
        "version-gate-switch-connection",
        "Switch connection…",
        ButtonVariant::Neutral,
        theme,
    );
    if has_primary_action {
        actions = actions.child(switch_btn).child(check_again_btn);
    } else {
        actions = actions.child(check_again_btn).child(switch_btn);
    }

    let mut card = gate_card("version-gate-screen", theme)
        .child(header)
        .child(details);
    if let Some(hint) = channel_hint {
        card = card.child(crate::ui::updates::version_gate_channel_callout(
            state, hint, theme,
        ));
    }
    if let Some(result) = upgrade.result {
        card = card.child(result);
    }
    if !upgrade.replaces_actions {
        card = card.child(actions);
    }

    gate_screen("version-gate-root", card, theme)
}

/// Compact non-blocking warning strip shown at the top of the workspace when the connected
/// instance is one API major version behind this desktop app (`#1633` / `#1634`).
pub fn version_compatibility_banner(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let message = state.version_gate.banner_message()?;
    Some(
        col().w_full().px(24.0).pt(12.0).child(
            Callout::warning()
                .role("status")
                .label("Instance version compatibility warning")
                .description(message)
                .build(&theme.kit)
                .key("version-compatibility-banner"),
        ),
    )
}

/// Remote sign-in uses the browser so you never need to paste a token into the app.
pub fn remote_sign_in_panel(state: &AppState, theme: &UsineTheme) -> El {
    let (in_progress, title, subtitle) = match &state.browser_auth {
        BrowserAuthState::Idle => (
            false,
            "Sign in to remote instance",
            Some("Continue in your browser to authorize this app."),
        ),
        BrowserAuthState::Starting { .. } => (true, "Signing in", None),
        BrowserAuthState::Waiting { .. } => (true, "Waiting for the browser", None),
        BrowserAuthState::Exchanging { .. } => (true, "Completing sign-in", None),
        BrowserAuthState::Failed { .. } => (false, "Sign-in failed", None),
    };

    let header = gate_header(title, subtitle, in_progress, theme);
    let origin = remote_sign_in_origin(state);

    let mut panel = col()
        .key("remote-sign-in-panel")
        .w_full()
        .gap(16.0)
        .child(header)
        .child(gate_target_row(
            &icons::SERVER,
            "Remote instance",
            &origin,
            theme,
        ));

    if let Some(notice) = keychain_notice_callout("sign-in-no-keychain-notice", state, theme) {
        panel = panel.child(notice);
    } else {
        let explanation = if cfg!(target_os = "macos") {
            "usine saves a sign-in token in Keychain so you can reconnect. macOS may ask for permission to use it."
        } else if cfg!(target_os = "windows") {
            "usine saves a sign-in token in Windows Credential Manager so you can reconnect."
        } else {
            "usine saves a sign-in token in your system keychain so you can reconnect."
        };
        panel = panel.child(
            text(explanation)
                .key("sign-in-token-storage")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }

    let ghost_connections = open_connections_button(
        "signed-out-connections-btn",
        "Connections…",
        ButtonVariant::GhostMuted,
        theme,
    );
    let state_body = match &state.browser_auth {
        BrowserAuthState::Idle => remote_idle_actions(theme),
        BrowserAuthState::Starting { .. } | BrowserAuthState::Exchanging { .. } => {
            let status_copy = if matches!(state.browser_auth, BrowserAuthState::Starting { .. }) {
                "Starting sign-in…"
            } else {
                "Completing sign-in…"
            };
            status_box(theme.colors.border_subtle, theme)
                .child(
                    row()
                        .gap(12.0)
                        .center_y()
                        .child(usine_mark_running_el(16.0, theme))
                        .child(
                            text(status_copy)
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .wrap()
                                .grow(1.0)
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .flex_wrap()
                        .child(browser_auth_cancel_button(theme))
                        .child(ghost_connections),
                )
        }
        BrowserAuthState::Waiting { authorize_url, .. } => {
            let url = authorize_url.clone();
            let open_again = Button::new("Open again")
                .icon(&icons::EXTERNAL)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
                .build(&theme.kit)
                .key("browser-auth-open-again-btn");
            status_box(tone_border(theme.colors.accent), theme)
                .key("browser-auth-waiting")
                .child(
                    text("Approve access in your browser to return to usine.")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text_muted)
                        .wrap()
                        .w_full(),
                )
                .child(
                    row()
                        .w_full()
                        .pt(2.0)
                        .gap(8.0)
                        .center_y()
                        .flex_wrap()
                        .child(open_again)
                        .child(browser_auth_cancel_button(theme))
                        .child(ghost_connections),
                )
        }
        BrowserAuthState::Failed { message, .. } => col()
            .w_full()
            .gap(12.0)
            .child(
                Callout::danger()
                    .role("alert")
                    .description(message.clone())
                    .build(&theme.kit)
                    .key("browser-auth-error"),
            )
            .child(remote_idle_actions(theme)),
    };

    panel.child(state_body)
}

fn remote_idle_actions(theme: &UsineTheme) -> El {
    let sign_in_btn = Button::new("Sign in in browser")
        .icon(&icons::EXTERNAL)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState| {
            let connection_id = resolve_remote_connection_id(s);
            s.send(AppCommand::StartRemoteBrowserSignIn { connection_id });
        })
        .build(&theme.kit)
        .key("remote-browser-sign-in-btn");

    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(sign_in_btn)
        .child(open_connections_button(
            "signed-out-connections-btn",
            "Connections…",
            ButtonVariant::Neutral,
            theme,
        ))
}

pub(crate) fn pick_instance_folder(
    state: &AppState,
    tx: &mut Tx,
    on_pick: fn(&mut AppState, PathBuf, &mut Tx),
) {
    let opts = FileDialogOptions {
        title: "Choose usine instance folder".to_owned(),
        directory: Some(state.server.instance_dir.clone()),
        ..Default::default()
    };
    tx.open_folder(opts, move |s: &mut AppState, res, tx| {
        if let Ok(Some(path)) = res {
            on_pick(s, path, tx);
        }
    });
}

fn browser_auth_cancel_button(theme: &UsineTheme) -> El {
    Button::new("Cancel")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState| s.send(AppCommand::CancelBrowserSignIn))
        .build(&theme.kit)
        .key("browser-auth-cancel-btn")
}

/// Opens the Connections dialog and closes the Updates dialog.
pub(crate) fn open_connections_modal(state: &mut AppState) {
    state.updates_modal_open = false;
    crate::ui::desktop_plugins::close(state);
    state.add_remote_error = None;
    state.renaming_connection_id = None;
    state.connections_modal_open = true;
}

pub(crate) fn open_connections_button(
    key: &'static str,
    label: &'static str,
    variant: ButtonVariant,
    theme: &UsineTheme,
) -> El {
    Button::new(label)
        .icon(&icons::SERVER)
        .variant(variant)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::CONNECTIONS_OPEN, tx);
        })
        .build(&theme.kit)
        .key(key)
}

fn keychain_notice_callout(key: &'static str, state: &AppState, theme: &UsineTheme) -> Option<El> {
    let notice = state.keychain_status.notice()?;
    Some(
        Callout::warning()
            .role("note")
            .title("Sign-in lasts until you quit")
            .description(notice.to_owned())
            .build(&theme.kit)
            .key(key),
    )
}

fn base_row(theme: &UsineTheme) -> El {
    panel_card(row(), theme).w_full().center_y()
}

fn status_box(border: Color, theme: &UsineTheme) -> El {
    nested_standard_card(theme).border(1.0, border)
}

fn detail_kv_row(
    key: &'static str,
    label: &'static str,
    value: String,
    value_color: Color,
    theme: &UsineTheme,
) -> El {
    let tip = value.clone();
    row()
        .key(key)
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .child(
            text(label)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted)
                .w(68.0)
                .shrink_by(0.0),
        )
        .child(
            text(value)
                .font(theme.mono_sm())
                .color(value_color)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .truncate()
                .help(tip),
        )
}

fn active_saved_connection(state: &AppState) -> Option<&SavedConnection> {
    state.active_connection()
}

fn browser_auth_target(auth: &BrowserAuthState) -> Option<(&str, &str)> {
    match auth {
        BrowserAuthState::Starting {
            connection_id,
            origin,
        }
        | BrowserAuthState::Waiting {
            connection_id,
            origin,
            ..
        }
        | BrowserAuthState::Exchanging {
            connection_id,
            origin,
        }
        | BrowserAuthState::Failed {
            connection_id,
            origin,
            ..
        } => Some((connection_id, origin)),
        BrowserAuthState::Idle => None,
    }
}

fn resolve_remote_connection_id(state: &AppState) -> String {
    if let Some(conn) = active_saved_connection(state)
        && conn.is_remote()
    {
        return conn.id.clone();
    }
    if let Some(origin) = state
        .server
        .url
        .as_deref()
        .or(state.server.remote_origin.as_deref())
    {
        let normalized = normalize_origin(origin);
        if let Some(conn) = state.connections.iter().find(|c| {
            c.origin()
                .is_some_and(|o| normalize_origin(o) == normalized)
        }) {
            return conn.id.clone();
        }
    }
    state
        .effective_connection_id()
        .map(ToOwned::to_owned)
        .or_else(|| {
            browser_auth_target(&state.browser_auth)
                .filter(|(id, _)| !id.is_empty())
                .map(|(id, _)| id.to_owned())
        })
        .unwrap_or_default()
}

fn remote_sign_in_origin(state: &AppState) -> String {
    if let Some((_, origin)) = browser_auth_target(&state.browser_auth)
        && !origin.trim().is_empty()
    {
        return origin.to_owned();
    }
    if let Some(origin) = active_saved_connection(state).and_then(SavedConnection::origin) {
        return origin.to_owned();
    }
    state
        .server
        .url
        .clone()
        .or_else(|| state.server.remote_origin.clone())
        .unwrap_or_else(|| "Remote usine instance".to_owned())
}

fn active_target_label(state: &AppState) -> String {
    if is_remote_connection(state) {
        return remote_sign_in_origin(state);
    }
    active_saved_connection(state)
        .and_then(SavedConnection::instance_dir)
        .map_or_else(
            || state.server.instance_dir.display().to_string(),
            |d| d.display().to_string(),
        )
}

fn version_gate_values(gate: &VersionGateState) -> (String, String) {
    let tag = |v: &str| {
        let t = v.trim();
        if t.starts_with(['v', 'V']) {
            t.to_owned()
        } else {
            format!("v{t}")
        }
    };
    match gate {
        VersionGateState::Mismatched { server, client } => (tag(client), tag(server)),
        VersionGateState::ClientTooOld {
            server,
            client,
            server_major,
            supported_major,
        }
        | VersionGateState::ServerTooOld {
            server,
            client,
            server_major,
            supported_major,
        } => (
            format!("{} (API v{supported_major})", tag(client)),
            format!("{} (API v{server_major})", tag(server)),
        ),
        _ => (tag(CLIENT_VERSION), "vunknown".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::rune_json::Value;
    use rune::{Env, Runtime, Tx};
    use tokio::sync::mpsc;
    use usine_rune_core::commands::{
        AppCommand, BackendEvent, BrowserAuthState, InstanceUpgrade, ServerPhase, TokenView,
        UpgradePhase,
    };
    use usine_rune_core::config::SavedConnection;
    use usine_rune_core::keychain::KeychainStatus;
    use usine_rune_core::version_gate::VersionGateState;

    use crate::state::{AppState, PendingConnectionSwitch, Route, scenes};
    use crate::ui::tests_layout::assert_label_above;
    use crate::ui::{on_key, view};

    const INTERACTIVE_ROLES: &[&str] = &[
        "button",
        "default-button",
        "tab",
        "switch",
        "check-box",
        "combo-box",
        "editable-combo-box",
        "text-input",
        "multiline-text-input",
        "search-input",
        "password-input",
        "radio-button",
        "slider",
        "spin-button",
        "menu-item",
    ];

    fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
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

    fn collect_unlabeled_interactive(node: &Value, path: &mut Vec<String>, out: &mut Vec<String>) {
        let role = node.get("role").and_then(Value::as_str).unwrap_or("");
        let key = node.get("key").and_then(Value::as_str).unwrap_or("");
        path.push(if key.is_empty() {
            role.to_owned()
        } else {
            format!("{role}#{key}")
        });
        if INTERACTIVE_ROLES.contains(&role) {
            let name = node
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if name.is_empty() {
                out.push(format!("{} (role={role}, key={key:?})", path.join(" > ")));
            }
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for child in children {
                collect_unlabeled_interactive(child, path, out);
            }
        }
        path.pop();
    }

    fn assert_a11y_clean(rt: &Runtime<AppState>, context: &str) {
        let tree = rt.accessibility_json();
        let mut path = Vec::new();
        let mut unlabeled = Vec::new();
        collect_unlabeled_interactive(&tree, &mut path, &mut unlabeled);
        assert!(
            unlabeled.is_empty(),
            "[{context}] found unlabeled interactive nodes: {unlabeled:?}"
        );
    }

    fn overview_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-conn-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .expect("overview scene");
        setup_fn(&mut state);
        let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    }

    #[test]
    fn version_gate_blocks_with_both_versions_no_reload_and_opens_connections_modal() {
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let remote = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Production".to_owned()),
        );
        rt.state.active_connection_id = Some(remote.id.clone());
        rt.state.connections = vec![
            SavedConnection::local(PathBuf::from("/tmp/local-usine")),
            remote,
        ];
        rt.state.server.remote_origin = Some("prod.usine.example.com".to_owned());
        rt.state.server.url = Some("https://prod.usine.example.com".to_owned());
        rt.state.updater.install_source = usine_rune_core::updater::InstallSource::DirectAutoUpdate;
        rt.state.updater.build_channel = "stable".to_owned();
        rt.state.updater.current_version = "0.14.0".to_owned();
        rt.state.updater.active_channel = usine_rune_core::version_gate::UpdateChannel::Stable;
        rt.state.version_gate = VersionGateState::Mismatched {
            server: "0.15.0".to_owned(),
            client: "0.14.0".to_owned(),
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("version-gate-screen").is_some());
        assert!(rt.find("version-gate-switch-connection").is_some());
        assert!(rt.find("version-gate-check-again-btn").is_some());
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "App update required"));
        assert!(texts.iter().any(|t| t.contains("Update this app")));
        assert!(rt.find("version-gate-check-updates-btn").is_some());
        assert!(texts.iter().any(|t| t == "v0.14.0"));
        assert!(texts.iter().any(|t| t == "v0.15.0"));
        assert!(
            !texts.iter().any(|t| t.eq_ignore_ascii_case("reload")),
            "desktop version mismatch screen must not render a Reload button; got: {texts:?}"
        );
        assert_a11y_clean(&rt, "version-gate-mismatched");

        // Long prerelease strings must never overflow the version-gate card container.
        rt.state.updater.build_channel = "next".to_owned();
        rt.state.updater.current_version = "0.10.1-next.903.g7376d45.1.1".to_owned();
        rt.state.updater.active_channel = usine_rune_core::version_gate::UpdateChannel::Next;
        rt.state.version_gate = VersionGateState::Mismatched {
            server: "0.10.1-next.901.gcfdb0ee.1.1".to_owned(),
            client: "0.10.1-next.903.g7376d45.1.1".to_owned(),
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Instance upgrade required"));
        assert!(texts.iter().any(|t| t.contains("Upgrade this instance")));
        assert!(rt.find("version-gate-check-updates-btn").is_none());
        assert!(rt.find("version-gate-switch-channel-btn").is_none());
        assert!(rt.find("version-gate-check-again-btn").is_some());
        let card_rect = rt.presented("version-gate-screen").expect("card rect").0;
        let card_right = card_rect[0] + card_rect[2];
        for key in [
            "version-gate-client-pill",
            "version-gate-server-pill",
            "version-gate-target-row",
        ] {
            let rect = rt.presented(key).expect(key).0;
            assert!(
                rect[0] + rect[2] <= card_right + 0.5,
                "`{key}` overflowed version-gate card ({} > {card_right})",
                rect[0] + rect[2]
            );
        }

        // Next client on Stable instance shows channel switch button without duplicate check-updates button.
        rt.state.updater.build_channel = "next".to_owned();
        rt.state.updater.current_version = "0.15.0-next.12.gabcdef1.1.1".to_owned();
        rt.state.updater.active_channel = usine_rune_core::version_gate::UpdateChannel::Next;
        rt.state.version_gate = VersionGateState::Mismatched {
            server: "0.14.0".to_owned(),
            client: "0.15.0-next.12.gabcdef1.1.1".to_owned(),
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("version-gate-channel-hint").is_some());
        assert!(rt.find("version-gate-switch-channel-btn").is_some());
        assert!(rt.find("version-gate-check-updates-btn").is_none());
        assert!(collect_text(&rt).iter().any(|t| t == "Switch to Stable…"));
        assert_a11y_clean(&rt, "version-gate-next-on-stable");

        // Clicking Check again dispatches RetryServer so upgraded instances can be re-probed.
        rt.click("version-gate-check-again-btn");
        rt.frame(1.0 / 60.0);
        assert!(matches!(rx.try_recv(), Ok(AppCommand::RetryServer)));

        rt.click("version-gate-switch-connection");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.connections_modal_open);
        assert!(rt.find("connections-list").is_some());
        assert_a11y_clean(&rt, "version-gate-connections-modal");
    }

    /// Shows the version gate of an instance that is one build behind, with `upgrade`.
    fn behind_runtime(
        upgrade: InstanceUpgrade,
    ) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        rt.state.version_gate = VersionGateState::Mismatched {
            server: "0.10.1-next.1266.gabcdef1.1.1".to_owned(),
            client: "0.10.1-next.1308.g7376d45.1.1".to_owned(),
        };
        show_upgrade(&mut rt, upgrade);
        (rt, rx)
    }

    fn show_upgrade(rt: &mut Runtime<AppState>, upgrade: InstanceUpgrade) {
        rt.state.apply_backend_event(
            BackendEvent::InstanceUpgradeChanged(upgrade),
            &mut Tx::default(),
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_a11y_clean(rt, "version-gate-upgrade");
    }

    #[test]
    fn upgrade_instance_asks_before_it_upgrades_and_then_shows_the_progress() {
        let (mut rt, mut rx) = behind_runtime(InstanceUpgrade::Available);
        assert!(rt.find("version-gate-check-again-btn").is_some());
        assert!(rt.find("version-gate-switch-connection").is_some());
        rt.click("version-gate-upgrade-btn");
        assert!(matches!(rx.try_recv(), Ok(AppCommand::ReadInstanceUpgrade)));

        let effect = "2 attempts stop their current command and resume.";
        let confirming = |sent| InstanceUpgrade::Confirming {
            version: "0.10.1-next.1308".to_owned(),
            effect: Some(effect.to_owned()),
            sent,
        };
        show_upgrade(&mut rt, confirming(false));
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == effect), "{texts:?}");
        assert!(
            texts
                .iter()
                .any(|t| t == "Version 0.10.1-next.1308 is available.")
        );
        assert!(rx.try_recv().is_err());
        rt.click("version-gate-upgrade-now-btn");
        assert!(matches!(rx.try_recv(), Ok(AppCommand::UpgradeInstance)));
        show_upgrade(&mut rt, confirming(true));
        rt.click("version-gate-upgrade-now-btn");
        assert!(rx.try_recv().is_err(), "a second press asks for nothing");

        let message = "usine upgrades to 0.10.1-next.1308.";
        show_upgrade(
            &mut rt,
            InstanceUpgrade::Running {
                phase: Some(UpgradePhase::Installing),
                message: Some(message.to_owned()),
            },
        );
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Installing"));
        assert!(texts.iter().any(|t| t == message));
        for button in [
            "version-gate-upgrade-now-btn",
            "version-gate-check-again-btn",
            "version-gate-switch-connection",
        ] {
            assert!(rt.find(button).is_none(), "{button}");
        }

        // An instance that gives no phase can have stopped the upgrade.
        show_upgrade(
            &mut rt,
            InstanceUpgrade::Running {
                phase: None,
                message: Some("Install failed.".to_owned()),
            },
        );
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Install failed."));
        assert!(!texts.iter().any(|t| t == "Installing"));
        assert!(rt.find("version-gate-switch-connection").is_some());
        rt.click("version-gate-check-again-btn");
        assert!(matches!(rx.try_recv(), Ok(AppCommand::RetryServer)));
    }

    /// Catches a command that moves a Stable instance to the channel of the app.
    #[test]
    fn the_upgrade_command_follows_the_channel_of_the_instance() {
        let (mut rt, _rx) = behind_runtime(InstanceUpgrade::NoSignIn);
        rt.state.version_gate = VersionGateState::Mismatched {
            server: "0.10.0".to_owned(),
            client: "0.10.1-next.1308.g7376d45.1.1".to_owned(),
        };
        show_upgrade(&mut rt, InstanceUpgrade::NoSignIn);
        assert!(collect_text(&rt).iter().any(|t| t == "usine upgrade"));
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        rt.click("version-gate-copy-command-btn");
        assert_eq!(clipboard.text().unwrap().as_str(), "usine upgrade");
    }

    /// Catches an upgrade that the screen still offers once the instance is newer than the app.
    #[test]
    fn an_app_that_is_too_old_offers_no_instance_upgrade() {
        for left_over in [InstanceUpgrade::Available, InstanceUpgrade::NoSignIn] {
            let (mut rt, _rx) = behind_runtime(left_over);
            let newer = VersionGateState::Mismatched {
                server: "0.10.1-next.1310.gabcdef1.1.1".to_owned(),
                client: "0.10.1-next.1308.g7376d45.1.1".to_owned(),
            };
            rt.state
                .apply_backend_event(BackendEvent::VersionGateChanged(newer), &mut Tx::default());
            rt.invalidate();
            rt.settle_all();
            rt.frame(1.0 / 60.0);
            let texts = collect_text(&rt);
            assert!(texts.iter().any(|t| t == "App update required"));
            assert!(!texts.iter().any(|t| t.starts_with("usine upgrade")));
            assert!(rt.find("version-gate-upgrade-btn").is_none());
            assert!(rt.find("version-gate-copy-command-btn").is_none());
        }
    }

    /// Catches a refusal that leaves the operator without a reason or the command to run.
    #[test]
    fn a_refused_instance_upgrade_says_what_to_do_instead() {
        let failed = InstanceUpgrade::Failed {
            message: "npm can't install it.".to_owned(),
        };
        for (upgrade, reason, command) in [
            (InstanceUpgrade::NoSignIn, None, true),
            (
                InstanceUpgrade::NotAdmin,
                Some("Ask an admin of this instance to upgrade it."),
                false,
            ),
            (
                InstanceUpgrade::NoNewerRelease,
                Some("This instance has no newer release on its channel."),
                true,
            ),
            (failed, Some("npm can't install it."), false),
        ] {
            let (mut rt, _rx) = behind_runtime(upgrade.clone());
            let texts = collect_text(&rt);
            if let Some(reason) = reason {
                assert!(texts.iter().any(|t| t == reason), "{upgrade:?} {texts:?}");
            }
            assert!(rt.find("version-gate-upgrade-btn").is_none(), "{upgrade:?}");
            assert!(rt.find("version-gate-check-again-btn").is_some());
            assert_eq!(
                texts.iter().any(|t| t == "usine upgrade --channel next"),
                command,
                "{upgrade:?}"
            );
            if command {
                let clipboard = rune::clipboard::memory();
                rt.use_clipboard(&clipboard);
                rt.click("version-gate-copy-command-btn");
                assert_eq!(
                    clipboard.text().unwrap().as_str(),
                    "usine upgrade --channel next"
                );
            }
        }
    }

    #[test]
    fn one_major_behind_renders_non_blocking_status_banner_in_shell() {
        let (mut rt, _rx) = overview_runtime();
        assert!(rt.find("version-compatibility-banner").is_none());

        rt.state.version_gate = VersionGateState::OneMajorBehind {
            server: "1.9.0".to_owned(),
            client: "2.0.0".to_owned(),
            server_major: 1,
            supported_major: 2,
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("version-gate-screen").is_none());
        assert!(rt.find("version-compatibility-banner").is_some());
        let texts = collect_text(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("1.9.0") && t.contains("API v1"))
        );
        assert_a11y_clean(&rt, "one-major-behind-banner");
    }

    #[test]
    fn remote_sign_in_panel_covers_all_browser_auth_states_without_code_or_token_inputs() {
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let remote = SavedConnection::remote(
            "https://usine.example.com".to_owned(),
            Some("Remote".to_owned()),
        );
        let remote_id = remote.id.clone();
        rt.state.connections = vec![remote];
        rt.state.active_connection_id = Some(remote_id.clone());
        rt.state.server.remote_origin = Some("usine.example.com".to_owned());
        rt.state.server.url = Some("https://usine.example.com".to_owned());
        rt.state.overview = None;
        rt.state.server.phase = ServerPhase::CheckingSavedSignIn;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        #[cfg(target_os = "macos")]
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("sign-in token") && t.contains("Keychain"))
        );

        rt.state.server.phase = ServerPhase::Idle;
        rt.state.signed_out = true;
        rt.state.keychain_status = KeychainStatus::Available;
        rt.state.browser_auth = BrowserAuthState::Idle;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("signed-out-screen").is_some());
        assert!(rt.find("sign-in-token-storage").is_some());
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("sign-in token"))
        );
        assert!(rt.find("sign-in-no-keychain-notice").is_none());
        assert_a11y_clean(&rt, "remote-sign-in-with-keychain");

        rt.state.keychain_status = KeychainStatus::Unavailable("locked".to_owned());
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("sign-in-token-storage").is_none());
        assert!(rt.find("sign-in-no-keychain-notice").is_some());
        assert!(rt.find("remote-browser-sign-in-btn").is_some());
        assert!(rt.find("signed-out-connections-btn").is_some());
        assert!(
            rt.find("signed-out-switch-folder").is_none(),
            "remote sign-in panel should not show a local Switch folder button"
        );
        let idle_texts = collect_text(&rt);
        assert!(
            !idle_texts.iter().any(|t| t.contains("USINE_TOKEN")),
            "remote sign-in screen must not show USINE_TOKEN CLI instructions"
        );
        let tree_str = rt.accessibility_json().to_string();
        assert!(
            !tree_str.contains("\"text-input\""),
            "remote sign-in screen must never contain pasted-link or code-entry inputs"
        );
        assert_a11y_clean(&rt, "remote-sign-in-idle");

        rt.click("remote-browser-sign-in-btn");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("StartRemoteBrowserSignIn command");
        assert!(matches!(
            cmd,
            AppCommand::StartRemoteBrowserSignIn { ref connection_id } if connection_id == &remote_id
        ));

        rt.state.browser_auth = BrowserAuthState::Waiting {
            connection_id: remote_id.clone(),
            origin: "https://usine.example.com".to_owned(),
            request_id: "req-1".to_owned(),
            authorize_url: "https://usine.example.com/auth/link/req-1".to_owned(),
            enrolling_first_member: false,
            expires_at_ms: 1_900_000_000_000,
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("browser-auth-waiting").is_some());
        assert!(rt.find("browser-auth-open-again-btn").is_some());
        assert!(rt.find("browser-auth-cancel-btn").is_some());
        let waiting_texts = collect_text(&rt);
        assert_eq!(
            waiting_texts
                .iter()
                .filter(|t| t.as_str() == "Waiting for the browser")
                .count(),
            1,
            "Waiting state must render 'Waiting for the browser' exactly once; got: {waiting_texts:?}"
        );
        assert_a11y_clean(&rt, "remote-sign-in-waiting");

        rt.click("browser-auth-cancel-btn");
        rt.frame(1.0 / 60.0);
        assert!(matches!(rx.try_recv(), Ok(AppCommand::CancelBrowserSignIn)));

        rt.state.browser_auth = BrowserAuthState::Failed {
            connection_id: remote_id,
            origin: "https://usine.example.com".to_owned(),
            message: "Browser callback timed out.".to_owned(),
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("browser-auth-error").is_some());
        assert!(rt.find("remote-browser-sign-in-btn").is_some());
        assert_a11y_clean(&rt, "remote-sign-in-failed");
    }

    #[test]
    fn connections_modal_lists_selects_removes_and_validates_remote_form() {
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let local = SavedConnection::local(PathBuf::from("/tmp/local-one"));
        let remote = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Prod".to_owned()),
        );
        let local_id = local.id.clone();
        let remote_id = remote.id.clone();

        rt.state.connections = vec![local, remote];
        rt.state.active_connection_id = Some(remote_id.clone());
        rt.state.server.remote_origin = Some("prod.usine.example.com".to_owned());
        rt.state.keychain_status = KeychainStatus::Unavailable("no daemon".to_owned());
        rt.state.current_device_token = Some(TokenView {
            id: "tok-1".to_owned(),
            name: "MacBook Pro desktop".to_owned(),
            created_at: 1_700_000_000_000,
            last_used_at: None,
            kind: "device".to_owned(),
            scopes: Vec::new(),
            operations: None,
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        });
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        rt.click("sidebar-account");
        rt.settle_all();
        rt.click("sidebar-account-menu-item-connections");
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.state.connections_modal_open);
        assert!(rt.find("connections-no-keychain-notice").is_some());
        assert!(rt.find("connections-active-token").is_some());
        assert!(rt.find("connections-list").is_some());
        assert!(rt.find("connections-add-local-btn").is_some());
        assert_label_above(&rt, "connections-remote-origin-input", "Origin URL");
        assert_label_above(
            &rt,
            "connections-remote-name-input",
            "Display name (optional)",
        );
        assert!(rt.find(&format!("connection-remove-{local_id}")).is_some());
        assert_a11y_clean(&rt, "connections-modal-open");

        rt.click("connections-add-remote-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.connections_modal_open);
        assert!(rt.state.add_remote_error.is_some());
        assert!(rt.find("connections-add-remote-error").is_some());
        assert!(rx.try_recv().is_err());

        rt.state.add_remote_origin.text = "https://staging.usine.example.com/".to_owned();
        rt.state.add_remote_name.text = "Staging".to_owned();
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("connections-add-remote-btn");
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.connections_modal_open);
        assert_eq!(rt.state.add_remote_error, None);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::AddRemoteConnection { origin, name })
                if origin == "https://staging.usine.example.com"
                    && name.as_deref() == Some("Staging")
        ));

        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click(&format!("connection-remove-{local_id}"));
        rt.frame(1.0 / 60.0);
        // Closing the modal can expose a detail link under the pointer.
        let mut next_action = || {
            std::iter::from_fn(|| rx.try_recv().ok())
                .find(|cmd| !matches!(cmd, AppCommand::HoverDetail { .. }))
        };
        assert!(
            matches!(next_action(), Some(AppCommand::RemoveConnection { id }) if id == local_id)
        );

        rt.click(&format!("connection-select-{local_id}"));
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.connections_modal_open);
        assert!(
            matches!(next_action(), Some(AppCommand::SelectConnection { id }) if id == local_id)
        );
    }

    #[test]
    fn connections_modal_inline_rename_emits_command_and_passes_a11y() {
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let local = SavedConnection::local(PathBuf::from("/tmp/local-rename"));
        let remote = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Prod".to_owned()),
        );
        let remote_id = remote.id.clone();

        rt.state.connections = vec![local, remote];
        rt.state.active_connection_id = Some(remote_id.clone());
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let rename_btn_key = format!("connection-rename-{remote_id}");
        assert!(rt.find(&rename_btn_key).is_some());
        assert_a11y_clean(&rt, "connections-modal-before-rename");

        rt.click(&rename_btn_key);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert_eq!(
            rt.state.renaming_connection_id.as_deref(),
            Some(remote_id.as_str())
        );
        assert_eq!(rt.state.rename_connection_input.text, "Prod");
        assert!(
            rt.find(&format!("connection-rename-input-{remote_id}"))
                .is_some()
        );
        assert!(
            rt.find(&format!("connection-rename-save-{remote_id}"))
                .is_some()
        );
        assert!(
            rt.find(&format!("connection-rename-cancel-{remote_id}"))
                .is_some()
        );
        assert_a11y_clean(&rt, "connections-modal-renaming");

        // Cancel clears inline rename mode without emitting a command.
        rt.click(&format!("connection-rename-cancel-{remote_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.renaming_connection_id, None);
        assert!(rx.try_recv().is_err());

        // Re-enter rename, enter a new name with surrounding whitespace, and save.
        rt.click(&rename_btn_key);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.state
            .rename_connection_input
            .replace_text("  Production EU  ");
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_a11y_clean(&rt, "connections-modal-renaming-edited");

        rt.click(&format!("connection-rename-save-{remote_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.renaming_connection_id, None);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::RenameConnection { id, name })
                if id == remote_id && name == "Production EU"
        ));
        assert_a11y_clean(&rt, "connections-modal-after-rename");
    }

    #[test]
    fn connections_switch_guards_unsaved_edits_preserves_draft_on_stay_and_switches_on_discard() {
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let local_a = SavedConnection::local(PathBuf::from("/tmp/local-a"));
        let local_b = SavedConnection::local(PathBuf::from("/tmp/local-b"));
        let local_a_id = local_a.id.clone();
        let local_b_id = local_b.id.clone();
        rt.state.connections = vec![local_a, local_b];
        rt.state.active_connection_id = Some(local_a_id);

        // 1. Dirty configuration entity editor blocks switching via Connections modal.
        rt.state.entity_editor.editing = true;
        rt.state.entity_editor.dirty = true;
        rt.state.route = Route::Workers;
        rt.state
            .entity_editor
            .source_input
            .replace_text("unsaved-draft: true");
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        rt.click(&format!("connection-select-{local_b_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(!rt.state.connections_modal_open);
        assert!(rt.find("leave-guard-stay-btn").is_some());
        assert!(rt.find("leave-guard-discard-btn").is_some());
        assert!(
            rx.try_recv().is_err(),
            "switch must wait for leave confirmation"
        );

        // Clicking Stay preserves the dirty draft and emits no switch command.
        rt.click("leave-guard-stay-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-stay-btn").is_none());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "unsaved-draft: true"
        );
        assert!(rx.try_recv().is_err());

        // Triggering AddLocalConnection through the same guard then confirming Discard dispatches it.
        let switch = PendingConnectionSwitch::AddLocalConnection {
            instance_dir: PathBuf::from("/tmp/local-new"),
            name: None,
        };
        rt.update(|state, tx| state.request_connection_switch(switch, tx));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-discard-btn").is_some());
        assert!(rx.try_recv().is_err());

        rt.click("leave-guard-discard-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.entity_editor.dirty);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::AddLocalConnection { instance_dir, name: None })
                if instance_dir == std::path::Path::new("/tmp/local-new")
        ));

        // 2. Dirty Loops route editor also blocks connection switches until confirmed.
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let mut loops_state = AppState::new(PathBuf::from("/tmp/usine-loops-conn-test"), Some(tx2));
        let (_, setup_loops) = scenes()
            .iter()
            .find(|(name, _)| *name == "loops-drawer")
            .expect("loops-drawer scene");
        setup_loops(&mut loops_state);
        let loop_local_a = SavedConnection::local(PathBuf::from("/tmp/local-a"));
        let loop_local_b = SavedConnection::local(PathBuf::from("/tmp/local-b"));
        let loop_b_id = loop_local_b.id.clone();
        loops_state.active_connection_id = Some(loop_local_a.id.clone());
        loops_state.connections = vec![loop_local_a, loop_local_b];
        let mut lrt = Runtime::new(loops_state, view, (1360.0, 860.0), Env::new(true, 1.0));
        lrt.on_key = Some(on_key);
        lrt.frame(0.0);
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        while rx2.try_recv().is_ok() {}

        // Make loops draft dirty via a real drawer interaction, then drain any preview commands.
        lrt.click("drawer-trig-without-rm-blocked");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        while rx2.try_recv().is_ok() {}

        lrt.state.connections_modal_open = true;
        lrt.invalidate();
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);

        lrt.click(&format!("connection-select-{loop_b_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.find("leave-guard-stay-btn").is_some());
        assert!(lrt.find("leave-guard-discard-btn").is_some());
        assert!(rx2.try_recv().is_err());

        lrt.click("leave-guard-stay-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        assert!(rx2.try_recv().is_err());

        lrt.state.connections_modal_open = true;
        lrt.invalidate();
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click(&format!("connection-select-{loop_b_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click("leave-guard-discard-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(matches!(
            rx2.try_recv(),
            Ok(AppCommand::SelectConnection { id }) if id == loop_b_id
        ));
    }

    #[test]
    fn version_gate_keeps_updates_reachable_after_channel_switch_and_gates_package_managers() {
        use usine_rune_core::updater::{InstallSource, UpdaterStatus};
        use usine_rune_core::version_gate::UpdateChannel;

        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        rt.state.version_gate = VersionGateState::Mismatched {
            server: "0.14.0".to_owned(),
            client: "0.15.0-next.12.gabcdef1.1.1".to_owned(),
        };
        rt.state.updater.current_version = "0.15.0-next.12.gabcdef1.1.1".to_owned();
        rt.state.updater.build_channel = "next".to_owned();
        rt.state.updater.active_channel = UpdateChannel::Next;
        rt.state.updater.install_source = InstallSource::DirectAutoUpdate;
        rt.state.updater.status = UpdaterStatus::Idle;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Confirming Next -> Stable switches active_channel immediately; closing Updates during
        // download, before restart, or after failure must keep an Updates button reachable.
        rt.state.updater.active_channel = UpdateChannel::Stable;
        rt.state.updater.pending_channel_switch = None;
        rt.state.updater.status = UpdaterStatus::ReadyToRestart {
            version: "0.14.0".to_owned(),
            notes_url: None,
            is_channel_switch: true,
        };
        rt.state.updates_modal_open = false;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("version-gate-open-updates-btn").is_some());
        assert!(collect_text(&rt).iter().any(|t| t == "Restart to update…"));
        rt.click("version-gate-open-updates-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.updates_modal_open);
        assert!(rt.find("updates-restart-btn").is_some());

        // Closing Updates after a download error must still allow reopening to retry.
        rt.state.updates_modal_open = false;
        rt.state.updater.status = UpdaterStatus::Error {
            message: "Network interrupted".to_owned(),
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("version-gate-open-updates-btn").is_some());
        assert!(collect_text(&rt).iter().any(|t| t == "Retry update…"));
        rt.click("version-gate-open-updates-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.updates_modal_open);
        assert!(rt.find("updates-retry-btn").is_some());

        // Package-managed Next build on Stable instance must not offer a dead channel-switch button.
        rt.state.updates_modal_open = false;
        rt.state.updater.active_channel = UpdateChannel::Next;
        rt.state.updater.install_source = InstallSource::PackageManager {
            kind: "apt".to_owned(),
            display_name: "APT".to_owned(),
            update_command: Some(
                "sudo apt update && sudo apt install --only-upgrade usine".to_owned(),
            ),
        };
        rt.state.updater.status = UpdaterStatus::PackageManaged {
            available_version: None,
            manager: "APT".to_owned(),
            command: Some("sudo apt update && sudo apt install --only-upgrade usine".to_owned()),
            notes_url: None,
        };
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("version-gate-switch-channel-btn").is_none());
        assert!(rt.find("version-gate-check-updates-btn").is_none());
        assert!(rt.find("version-gate-open-updates-btn").is_none());
        assert!(rt.find("version-gate-channel-hint").is_some());
        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(
                |t| t.contains("managed by APT") && t.contains("channel switching is disabled")
            ),
            "expected package manager recovery guidance, got: {texts:?}"
        );
        assert_a11y_clean(&rt, "version-gate-package-managed-next-on-stable");
    }

    #[test]
    fn removing_active_connection_guards_unsaved_edits_while_inactive_removal_proceeds() {
        // 1. Dirty configuration entity editor in active folder A blocks removing A,
        //    preserves both draft and saved connection on Stay, allows immediate removal
        //    of inactive folder B, and dispatches RemoveConnection(A) on Discard.
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let local_a = SavedConnection::local(PathBuf::from("/tmp/local-remove-a"));
        let local_b = SavedConnection::local(PathBuf::from("/tmp/local-remove-b"));
        let local_a_id = local_a.id.clone();
        let local_b_id = local_b.id.clone();
        rt.state.connections = vec![local_a, local_b];
        rt.state.active_connection_id = Some(local_a_id.clone());
        rt.state.entity_editor.editing = true;
        rt.state.entity_editor.dirty = true;
        rt.state.route = Route::Workers;
        rt.state
            .entity_editor
            .source_input
            .replace_text("unsaved-remove-draft: true");
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        rt.click(&format!("connection-remove-{local_a_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.connections_modal_open);
        assert!(rt.find("leave-guard-stay-btn").is_some());
        assert!(rt.find("leave-guard-discard-btn").is_some());
        assert!(
            rx.try_recv().is_err(),
            "removing active connection must wait for leave confirmation"
        );
        assert_a11y_clean(&rt, "remove-active-entity-leave-guard");

        rt.click("leave-guard-stay-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-stay-btn").is_none());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "unsaved-remove-draft: true"
        );
        assert_eq!(rt.state.connections.len(), 2);
        assert_eq!(
            rt.state.active_connection_id.as_deref(),
            Some(local_a_id.as_str())
        );
        assert!(rx.try_recv().is_err());

        // Removing inactive B proceeds immediately without opening the leave guard.
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click(&format!("connection-remove-{local_b_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.leave_guard.is_none());
        assert!(rt.find("leave-guard-stay-btn").is_none());
        assert!(rt.state.entity_editor.dirty);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == local_b_id
        ));

        // Removing active A again and confirming Discard dispatches RemoveConnection(A).
        rt.click(&format!("connection-remove-{local_a_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-discard-btn").is_some());
        assert!(rx.try_recv().is_err());

        rt.click("leave-guard-discard-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.entity_editor.dirty);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == local_a_id
        ));

        // 2. Dirty Loops editor on Route::Loops also guards removing active A while allowing inactive B.
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let mut loops_state =
            AppState::new(PathBuf::from("/tmp/usine-loops-remove-test"), Some(tx2));
        let (_, setup_loops) = scenes()
            .iter()
            .find(|(name, _)| *name == "loops-drawer")
            .expect("loops-drawer scene");
        setup_loops(&mut loops_state);
        let loop_a = SavedConnection::local(PathBuf::from("/tmp/local-loops-a"));
        let loop_b = SavedConnection::local(PathBuf::from("/tmp/local-loops-b"));
        let loop_a_id = loop_a.id.clone();
        let loop_b_id = loop_b.id.clone();
        loops_state.active_connection_id = Some(loop_a_id.clone());
        loops_state.connections = vec![loop_a, loop_b];
        let mut lrt = Runtime::new(loops_state, view, (1360.0, 860.0), Env::new(true, 1.0));
        lrt.on_key = Some(on_key);
        lrt.frame(0.0);
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        while rx2.try_recv().is_ok() {}

        lrt.click("drawer-trig-without-rm-blocked");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        while rx2.try_recv().is_ok() {}

        lrt.state.connections_modal_open = true;
        lrt.invalidate();
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);

        lrt.click(&format!("connection-remove-{loop_a_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(!lrt.state.connections_modal_open);
        assert!(lrt.find("leave-guard-stay-btn").is_some());
        assert!(lrt.find("leave-guard-discard-btn").is_some());
        assert!(rx2.try_recv().is_err());

        lrt.click("leave-guard-stay-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        assert_eq!(
            lrt.state.active_connection_id.as_deref(),
            Some(loop_a_id.as_str())
        );
        assert!(rx2.try_recv().is_err());

        // Inactive B removes immediately without leave guard.
        lrt.state.connections_modal_open = true;
        lrt.invalidate();
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click(&format!("connection-remove-{loop_b_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.leave_guard.is_none());
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        assert!(matches!(
            rx2.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == loop_b_id
        ));

        // Active A prompts and dispatches on Discard.
        lrt.click(&format!("connection-remove-{loop_a_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click("leave-guard-discard-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(!lrt.state.loops_ui.has_unsaved_changes());
        assert!(matches!(
            rx2.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == loop_a_id
        ));
    }

    #[test]
    fn version_gate_mounts_leave_guard_dialogs_on_mid_session_mismatch() {
        use usine_rune_core::commands::BackendEvent;

        // 1. Mid-session HTTP 426 with dirty configuration entity editor.
        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let remote = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Production".to_owned()),
        );
        let local = SavedConnection::local(PathBuf::from("/tmp/local-fallback"));
        let local_id = local.id.clone();
        rt.state.active_connection_id = Some(remote.id.clone());
        rt.state.connections = vec![remote, local];
        rt.state.server.remote_origin = Some("prod.usine.example.com".to_owned());
        rt.state.server.url = Some("https://prod.usine.example.com".to_owned());
        rt.state.entity_editor.editing = true;
        rt.state.entity_editor.dirty = true;
        rt.state.route = Route::Workers;
        rt.state
            .entity_editor
            .source_input
            .replace_text("mid-session-draft: true");

        // Deliver mid-session 426 (same-target Idle snapshot + Mismatched version gate).
        rt.update(|s, tx| {
            let mut idle_snap = s.server.clone();
            idle_snap.phase = ServerPhase::Idle;
            idle_snap.error = None;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(idle_snap), tx);
            s.apply_backend_event(
                BackendEvent::VersionGateChanged(VersionGateState::Mismatched {
                    server: "0.15.0".to_owned(),
                    client: "0.14.0".to_owned(),
                }),
                tx,
            );
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("version-gate-screen").is_some());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "mid-session-draft: true"
        );

        rt.click("version-gate-switch-connection");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.connections_modal_open);

        rt.click(&format!("connection-select-{local_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.connections_modal_open);
        assert!(
            rt.find("leave-guard-stay-btn").is_some(),
            "Stay button must be visible on version-gate blocking screen"
        );
        assert!(
            rt.find("leave-guard-discard-btn").is_some(),
            "Discard & leave button must be visible on version-gate blocking screen"
        );
        assert!(rx.try_recv().is_err());
        assert_a11y_clean(&rt, "version-gate-entity-leave-guard");

        // Stay preserves draft, stays on version gate, emits no switch command.
        rt.click("leave-guard-stay-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-stay-btn").is_none());
        assert!(rt.find("version-gate-screen").is_some());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "mid-session-draft: true"
        );
        assert!(rx.try_recv().is_err());

        // Switch again and confirm Discard & leave -> clears dirty and dispatches SelectConnection.
        rt.click("version-gate-switch-connection");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click(&format!("connection-select-{local_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click("leave-guard-discard-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.entity_editor.dirty);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::SelectConnection { id }) if id == local_id
        ));

        // 2. Mid-session HTTP 426 with dirty Loops editor on Route::Loops.
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let mut loops_state = AppState::new(PathBuf::from("/tmp/usine-loops-426-test"), Some(tx2));
        let (_, setup_loops) = scenes()
            .iter()
            .find(|(name, _)| *name == "loops-drawer")
            .expect("loops-drawer scene");
        setup_loops(&mut loops_state);
        let remote2 = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Production".to_owned()),
        );
        let local2 = SavedConnection::local(PathBuf::from("/tmp/local-loops-fallback"));
        let local2_id = local2.id.clone();
        loops_state.active_connection_id = Some(remote2.id.clone());
        loops_state.connections = vec![remote2, local2];
        loops_state.server.remote_origin = Some("prod.usine.example.com".to_owned());
        loops_state.server.url = Some("https://prod.usine.example.com".to_owned());
        let mut lrt = Runtime::new(loops_state, view, (1360.0, 860.0), Env::new(true, 1.0));
        lrt.on_key = Some(on_key);
        lrt.frame(0.0);
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        while rx2.try_recv().is_ok() {}

        lrt.click("drawer-trig-without-rm-blocked");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        while rx2.try_recv().is_ok() {}

        lrt.update(|s, tx| {
            let mut idle_snap = s.server.clone();
            idle_snap.phase = ServerPhase::Idle;
            idle_snap.error = None;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(idle_snap), tx);
            s.apply_backend_event(
                BackendEvent::VersionGateChanged(VersionGateState::Mismatched {
                    server: "0.15.0".to_owned(),
                    client: "0.14.0".to_owned(),
                }),
                tx,
            );
        });
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.find("version-gate-screen").is_some());
        assert!(lrt.state.loops_ui.has_unsaved_changes());

        lrt.click("version-gate-switch-connection");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click(&format!("connection-select-{local2_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(
            lrt.find("leave-guard-stay-btn").is_some(),
            "Loops Keep editing button must be visible on version-gate blocking screen"
        );
        assert!(
            lrt.find("leave-guard-discard-btn").is_some(),
            "Loops Discard button must be visible on version-gate blocking screen"
        );
        assert!(rx2.try_recv().is_err());
        assert_a11y_clean(&lrt, "version-gate-loops-leave-guard");

        // Stay keeps draft and version gate open without switching.
        lrt.click("leave-guard-stay-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.find("leave-guard-stay-btn").is_none());
        assert!(lrt.find("version-gate-screen").is_some());
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        assert!(rx2.try_recv().is_err());

        // Switch again and confirm Discard -> clears loops draft and dispatches SelectConnection.
        lrt.click("version-gate-switch-connection");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click(&format!("connection-select-{local2_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click("leave-guard-discard-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(!lrt.state.loops_ui.has_unsaved_changes());
        assert!(matches!(
            rx2.try_recv(),
            Ok(AppCommand::SelectConnection { id }) if id == local2_id
        ));
    }

    #[test]
    fn switching_local_to_remote_clears_stale_workspace_on_error_while_same_target_preserves_draft()
    {
        use usine_rune_core::commands::{BackendEvent, ServerSnapshot};

        let (mut rt, mut rx) = overview_runtime();
        while rx.try_recv().is_ok() {}
        let local_dir = rt.state.server.instance_dir.clone();
        let local = SavedConnection::local(local_dir.clone());
        let remote = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Production".to_owned()),
        );
        let local_id = local.id.clone();
        let remote_id = remote.id.clone();
        rt.state.connections = vec![local.clone(), remote.clone()];
        rt.state.active_connection_id = Some(local_id.clone());
        rt.state.entity_editor.editing = true;
        rt.state.entity_editor.dirty = true;
        rt.state.route = Route::Workers;
        rt.state
            .entity_editor
            .source_input
            .replace_text("local-draft: keep-me");

        // 1. Same-target ServerStatusChanged and ConnectionsUpdated preserve overview and draft.
        rt.update(|s, tx| {
            let mut restarting = s.server.clone();
            restarting.phase = ServerPhase::Restarting;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(restarting), tx);
            let mut ready = s.server.clone();
            ready.phase = ServerPhase::Ready;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(ready), tx);
            s.apply_backend_event(
                BackendEvent::ConnectionsUpdated {
                    connections: vec![local.clone(), remote.clone()],
                    active_connection_id: Some(local_id.clone()),
                    running_connection_id: Some(local_id.clone()),
                    keychain_status: KeychainStatus::Available,
                },
                tx,
            );
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.overview.is_some());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "local-draft: keep-me"
        );

        // 2. Switch from loaded local folder to saved remote via Connections -> Discard & leave.
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click(&format!("connection-select-{remote_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click("leave-guard-discard-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::SelectConnection { id }) if id == remote_id
        ));

        // Deliver remote switch events where `connect_remote` reuses the local `instance_dir`
        // and then fails to `ServerPhase::Error`.
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConnectionsUpdated {
                    connections: vec![local.clone(), remote.clone()],
                    active_connection_id: Some(remote_id.clone()),
                    running_connection_id: Some(remote_id.clone()),
                    keychain_status: KeychainStatus::Available,
                },
                tx,
            );
            let mut starting = ServerSnapshot::idle(local_dir.clone());
            starting.phase = ServerPhase::Starting;
            starting.remote_origin = Some("prod.usine.example.com".to_owned());
            starting.url = Some("https://prod.usine.example.com".to_owned());
            s.apply_backend_event(BackendEvent::ServerStatusChanged(starting), tx);

            let mut failed = ServerSnapshot::idle(local_dir.clone());
            failed.phase = ServerPhase::Error;
            failed.remote_origin = Some("prod.usine.example.com".to_owned());
            failed.url = Some("https://prod.usine.example.com".to_owned());
            failed.error = Some(
                "Could not connect to https://prod.usine.example.com: connection refused"
                    .to_owned(),
            );
            s.apply_backend_event(BackendEvent::ServerStatusChanged(failed), tx);
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(
            rt.state.overview.is_none(),
            "switching from local to remote must clear stale local overview"
        );
        assert!(rt.state.projects.is_empty());
        assert!(
            rt.state.entity_editor.source_input.text.is_empty(),
            "switching from local to remote must clear discarded editor text"
        );
        assert!(!rt.state.entity_editor.editing);
        assert!(
            rt.find("boot-screen").is_some(),
            "remote failure must render the boot/retry screen instead of stale local overview"
        );
        assert!(rt.find("boot-retry").is_some());
        assert!(rt.find("boot-error-callout").is_some());
        assert!(
            rt.find("nav-overview").is_none(),
            "stale local sidebar must not remain visible"
        );
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Could not connect to instance"));
        assert!(texts.iter().any(|t| t == "Retry connection"));
        assert_a11y_clean(&rt, "local-to-remote-error-screen");

        // 3. Direct ServerStatusChanged local -> remote (without ConnectionsUpdated) also resets
        //    stale state, and same-remote refresh preserves an in-progress remote draft.
        let (mut rt2, _rx2) = overview_runtime();
        let local_dir2 = rt2.state.server.instance_dir.clone();
        rt2.state.entity_editor.editing = true;
        rt2.state
            .entity_editor
            .source_input
            .replace_text("stale-local-editor");
        rt2.update(|s, tx| {
            let mut remote_err = ServerSnapshot::idle(local_dir2.clone());
            remote_err.phase = ServerPhase::Error;
            remote_err.remote_origin = Some("staging.usine.example.com".to_owned());
            remote_err.url = Some("https://staging.usine.example.com".to_owned());
            remote_err.error = Some("TLS handshake failed".to_owned());
            s.apply_backend_event(BackendEvent::ServerStatusChanged(remote_err), tx);
        });
        rt2.settle_all();
        rt2.frame(1.0 / 60.0);
        assert!(rt2.state.overview.is_none());
        assert!(rt2.state.entity_editor.source_input.text.is_empty());
        assert!(rt2.find("boot-screen").is_some());
        assert!(rt2.find("boot-retry").is_some());

        // Same-remote refresh preserves a remote draft.
        rt2.state.entity_editor.editing = true;
        rt2.state.entity_editor.dirty = true;
        rt2.state.route = Route::Workers;
        rt2.state
            .entity_editor
            .source_input
            .replace_text("remote-draft: stay");
        rt2.update(|s, tx| {
            let mut remote_ready = ServerSnapshot::idle(local_dir2);
            remote_ready.phase = ServerPhase::Ready;
            remote_ready.remote_origin = Some("staging.usine.example.com".to_owned());
            remote_ready.url = Some("https://staging.usine.example.com/".to_owned());
            s.apply_backend_event(BackendEvent::ServerStatusChanged(remote_ready), tx);
        });
        assert!(rt2.state.entity_editor.dirty);
        assert_eq!(
            rt2.state.entity_editor.source_input.text,
            "remote-draft: stay"
        );
    }

    #[test]
    fn removing_cli_override_running_connection_guards_unsaved_edits() {
        use usine_rune_core::commands::BackendEvent;

        // 1. Saved folders A (persisted active), B (running via CLI override), and C (inactive).
        let (mut rt, mut rx) = overview_runtime();
        rt.set_paint_keep_strict(true);
        while rx.try_recv().is_ok() {}
        let local_a = SavedConnection::local(PathBuf::from("/tmp/cli-override-a"));
        let local_b = SavedConnection::local(PathBuf::from("/tmp/cli-override-b"));
        let local_c = SavedConnection::local(PathBuf::from("/tmp/cli-override-c"));
        let local_a_id = local_a.id.clone();
        let local_b_id = local_b.id.clone();
        let local_c_id = local_c.id.clone();
        rt.state.explicit_cli_target = true;
        rt.state.server.instance_dir = PathBuf::from("/tmp/cli-override-b");
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConnectionsUpdated {
                    connections: vec![local_a.clone(), local_b.clone(), local_c.clone()],
                    active_connection_id: Some(local_a_id.clone()),
                    running_connection_id: Some(local_b_id.clone()),
                    keychain_status: KeychainStatus::Available,
                },
                tx,
            );
        });
        assert_eq!(
            rt.state.active_connection_id.as_deref(),
            Some(local_a_id.as_str())
        );
        assert_eq!(
            rt.state.running_connection_id.as_deref(),
            Some(local_b_id.as_str())
        );
        assert_eq!(
            rt.state.effective_connection_id(),
            Some(local_b_id.as_str())
        );

        // Make an unsaved configuration edit while running folder B.
        rt.state.entity_editor.editing = true;
        rt.state.entity_editor.dirty = true;
        rt.state.route = Route::Workers;
        rt.state
            .entity_editor
            .source_input
            .replace_text("cli-override-draft: true");
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Removing running folder B must open the leave guard rather than dispatching immediately.
        rt.click(&format!("connection-remove-{local_b_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.connections_modal_open);
        assert!(rt.find("leave-guard-stay-btn").is_some());
        assert!(rt.find("leave-guard-discard-btn").is_some());
        assert!(
            rx.try_recv().is_err(),
            "removing running CLI override B must wait for leave guard"
        );
        assert_a11y_clean(&rt, "remove-cli-override-running-b-guard");

        // Clicking Stay preserves both the draft and saved connection B.
        rt.click("leave-guard-stay-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-stay-btn").is_none());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "cli-override-draft: true"
        );
        assert!(rt.state.connections.iter().any(|c| c.id == local_b_id));
        assert!(rx.try_recv().is_err());

        // Removing persisted-active A while running B also triggers a backend switch, so it is guarded.
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click(&format!("connection-remove-{local_a_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-stay-btn").is_some());
        assert!(rx.try_recv().is_err());
        rt.click("leave-guard-stay-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "cli-override-draft: true"
        );

        // Removing third inactive folder C proceeds immediately without opening the leave guard.
        rt.state.connections_modal_open = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click(&format!("connection-remove-{local_c_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.leave_guard.is_none());
        assert!(rt.find("leave-guard-stay-btn").is_none());
        assert!(rt.state.entity_editor.dirty);
        assert_eq!(
            rt.state.entity_editor.source_input.text,
            "cli-override-draft: true"
        );
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == local_c_id
        ));

        // Removing running B again and confirming Discard & leave dispatches RemoveConnection(B).
        rt.click(&format!("connection-remove-{local_b_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("leave-guard-discard-btn").is_some());
        assert!(rx.try_recv().is_err());

        rt.click("leave-guard-discard-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.entity_editor.dirty);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == local_b_id
        ));
        assert_eq!(rt.paint_keep_mismatches(), 0);
        assert!(rt.live_only_warnings().is_empty());

        // 2. Dirty Loops editor while running CLI override B also guards removing B.
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let mut loops_state = AppState::new(PathBuf::from("/tmp/cli-override-loops-b"), Some(tx2));
        let (_, setup_loops) = scenes()
            .iter()
            .find(|(name, _)| *name == "loops-drawer")
            .expect("loops-drawer scene");
        setup_loops(&mut loops_state);
        let loop_a = SavedConnection::local(PathBuf::from("/tmp/cli-override-loops-a"));
        let loop_b = SavedConnection::local(PathBuf::from("/tmp/cli-override-loops-b"));
        let loop_a_id = loop_a.id.clone();
        let loop_b_id = loop_b.id.clone();
        loops_state.explicit_cli_target = true;
        loops_state.connections = vec![loop_a, loop_b];
        loops_state.active_connection_id = Some(loop_a_id);
        loops_state.running_connection_id = Some(loop_b_id.clone());
        loops_state.connections_loaded = true;
        let mut lrt = Runtime::new(loops_state, view, (1360.0, 860.0), Env::new(true, 1.0));
        lrt.set_paint_keep_strict(true);
        lrt.on_key = Some(on_key);
        lrt.frame(0.0);
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        while rx2.try_recv().is_ok() {}

        lrt.click("drawer-trig-without-rm-blocked");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        while rx2.try_recv().is_ok() {}

        lrt.state.connections_modal_open = true;
        lrt.invalidate();
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click(&format!("connection-remove-{loop_b_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.find("leave-guard-stay-btn").is_some());
        assert!(lrt.find("leave-guard-discard-btn").is_some());
        assert!(rx2.try_recv().is_err());

        lrt.click("leave-guard-stay-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(lrt.state.loops_ui.has_unsaved_changes());
        assert!(rx2.try_recv().is_err());

        lrt.state.connections_modal_open = true;
        lrt.invalidate();
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click(&format!("connection-remove-{loop_b_id}"));
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        lrt.click("leave-guard-discard-btn");
        lrt.settle_all();
        lrt.frame(1.0 / 60.0);
        assert!(!lrt.state.loops_ui.has_unsaved_changes());
        assert!(matches!(
            rx2.try_recv(),
            Ok(AppCommand::RemoveConnection { id }) if id == loop_b_id
        ));
        assert_eq!(lrt.paint_keep_mismatches(), 0);
        assert!(lrt.live_only_warnings().is_empty());
    }

    #[test]
    fn switching_from_mismatched_remote_to_failing_local_folder_clears_version_gate() {
        use usine_rune_core::commands::{BackendEvent, ServerSnapshot};

        let (mut rt, mut rx) = overview_runtime();
        rt.set_paint_keep_strict(true);
        while rx.try_recv().is_ok() {}
        let readonly_dir = PathBuf::from("/tmp/readonly-usine-folder");
        let local_ro = SavedConnection::local(readonly_dir.clone());
        let remote = SavedConnection::remote(
            "https://prod.usine.example.com".to_owned(),
            Some("Production".to_owned()),
        );
        let local_ro_id = local_ro.id.clone();
        let remote_id = remote.id.clone();

        // Start on a remote instance blocked by a pre-v1 version mismatch.
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConnectionsUpdated {
                    connections: vec![local_ro.clone(), remote.clone()],
                    active_connection_id: Some(remote_id.clone()),
                    running_connection_id: Some(remote_id.clone()),
                    keychain_status: KeychainStatus::Available,
                },
                tx,
            );
            let mut remote_idle = ServerSnapshot::idle(PathBuf::from("/tmp/usine-conn-test"));
            remote_idle.phase = ServerPhase::Idle;
            remote_idle.remote_origin = Some("prod.usine.example.com".to_owned());
            remote_idle.url = Some("https://prod.usine.example.com".to_owned());
            s.apply_backend_event(BackendEvent::ServerStatusChanged(remote_idle), tx);
            s.apply_backend_event(
                BackendEvent::VersionGateChanged(VersionGateState::Mismatched {
                    server: "0.15.0".to_owned(),
                    client: "0.14.0".to_owned(),
                }),
                tx,
            );
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.version_gate.blocks_connection());
        assert!(rt.find("version-gate-screen").is_some());
        assert!(rt.find("boot-screen").is_none());

        // Same-target ServerStatusChanged and ConnectionsUpdated refreshes must keep the mismatch.
        rt.update(|s, tx| {
            let mut remote_retry = s.server.clone();
            remote_retry.phase = ServerPhase::Starting;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(remote_retry), tx);
            let mut remote_idle = s.server.clone();
            remote_idle.phase = ServerPhase::Idle;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(remote_idle), tx);

            let mut renamed_remote = remote.clone();
            renamed_remote.name = "Prod Primary".to_owned();
            s.apply_backend_event(
                BackendEvent::ConnectionsUpdated {
                    connections: vec![local_ro.clone(), renamed_remote],
                    active_connection_id: Some(remote_id.clone()),
                    running_connection_id: Some(remote_id.clone()),
                    keychain_status: KeychainStatus::Available,
                },
                tx,
            );
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.version_gate.blocks_connection());
        assert!(rt.find("version-gate-screen").is_some());

        // Choose Switch connection… and pick the read-only local folder.
        rt.click("version-gate-switch-connection");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.state.connections_modal_open);
        rt.click(&format!("connection-select-{local_ro_id}"));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::SelectConnection { id }) if id == local_ro_id
        ));

        // Deliver the local switch and bootstrap permission failure WITHOUT any VersionGateChanged.
        let perm_error = format!(
            "failed to prepare instance directory at {}: Permission denied (os error 13)",
            readonly_dir.display()
        );
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConnectionsUpdated {
                    connections: vec![local_ro.clone(), remote.clone()],
                    active_connection_id: Some(local_ro_id.clone()),
                    running_connection_id: Some(local_ro_id.clone()),
                    keychain_status: KeychainStatus::Available,
                },
                tx,
            );
            let mut bootstrapping = ServerSnapshot::idle(readonly_dir.clone());
            bootstrapping.phase = ServerPhase::Bootstrapping;
            s.apply_backend_event(BackendEvent::ServerStatusChanged(bootstrapping), tx);

            let mut failed = ServerSnapshot::idle(readonly_dir.clone());
            failed.phase = ServerPhase::Error;
            failed.error = Some(perm_error.clone());
            s.apply_backend_event(BackendEvent::ServerStatusChanged(failed), tx);
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(
            !rt.state.version_gate.blocks_connection(),
            "switching targets must clear the previous remote version mismatch"
        );
        assert!(
            rt.find("version-gate-screen").is_none(),
            "old remote version-gate screen must not mask the local folder bootstrap error"
        );
        assert!(rt.find("boot-screen").is_some());
        assert!(rt.find("boot-error-callout").is_some());
        assert!(rt.find("boot-retry").is_some());
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Local server failed to start"));
        assert!(texts.iter().any(|t| t.contains("Permission denied")));
        assert!(!texts.iter().any(|t| t == "App update required"));
        assert_a11y_clean(&rt, "mismatched-remote-to-readonly-local-error");
        assert_eq!(rt.paint_keep_mismatches(), 0);
        assert!(rt.live_only_warnings().is_empty());

        // Direct ServerStatusChanged target switch (without ConnectionsUpdated or VersionGateChanged)
        // must also clear the stale blocking version gate and reveal the folder error.
        let (mut rt2, _rx2) = overview_runtime();
        rt2.set_paint_keep_strict(true);
        rt2.state.server.remote_origin = Some("prod.usine.example.com".to_owned());
        rt2.state.server.url = Some("https://prod.usine.example.com".to_owned());
        rt2.state.server.phase = ServerPhase::Idle;
        rt2.state.overview = None;
        rt2.state.version_gate = VersionGateState::Mismatched {
            server: "0.15.0".to_owned(),
            client: "0.14.0".to_owned(),
        };
        rt2.invalidate();
        rt2.settle_all();
        rt2.frame(1.0 / 60.0);
        assert!(rt2.find("version-gate-screen").is_some());

        rt2.update(|s, tx| {
            let mut local_err = ServerSnapshot::idle(readonly_dir.clone());
            local_err.phase = ServerPhase::Error;
            local_err.error = Some(perm_error.clone());
            s.apply_backend_event(BackendEvent::ServerStatusChanged(local_err), tx);
        });
        rt2.settle_all();
        rt2.frame(1.0 / 60.0);
        assert!(!rt2.state.version_gate.blocks_connection());
        assert!(rt2.find("version-gate-screen").is_none());
        assert!(rt2.find("boot-screen").is_some());
        assert!(rt2.find("boot-error-callout").is_some());
        assert!(
            collect_text(&rt2)
                .iter()
                .any(|t| t.contains("Permission denied"))
        );
        assert_eq!(rt2.paint_keep_mismatches(), 0);
        assert!(rt2.live_only_warnings().is_empty());
    }
}
