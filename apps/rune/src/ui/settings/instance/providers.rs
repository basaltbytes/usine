//! Dynamic provider connections card (credential targets, OAuth/device logins, API keys).

use rune::{El, TextEdit, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::api::types::{
    ProviderEntryView, ProviderLoginView, ProviderStatusView, ProviderTargetView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, full_time_label};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{brand_mark_el, empty_state, open_external_url, usine_mark_running_el};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::palette::page::PageButton;
use crate::ui::settings::editor::{settings_card, status_pill};

pub(super) fn provider_connections_card(state: &AppState, theme: &UsineTheme) -> El {
    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut AppState| {
            s.providers_error = None;
            s.send(AppCommand::LoadProviders);
        })
        .build(&theme.kit)
        .key("instance-providers-refresh");

    let mut body = col().w_full().gap(12.0);
    if let Some(err) = &state.providers_error {
        body = body.child(
            Callout::danger()
                .role("alert")
                .title("Could not load provider connections")
                .description(err.clone())
                .build(&theme.kit)
                .key("instance-providers-error"),
        );
    }

    match &state.providers {
        None => {
            body = body.child(empty_state(
                &icons::SPARKLES,
                "Provider status unavailable",
                "Check connected plans and API keys across your configured credential targets.",
                Some(
                    Button::new("Check provider connections")
                        .icon(&icons::REFRESH)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut AppState| {
                            s.providers_error = None;
                            s.send(AppCommand::LoadProviders);
                        })
                        .build(&theme.kit)
                        .key("instance-providers-check"),
                ),
                theme,
            ));
        }
        Some(providers) => {
            body = body.child(provider_targets_body(state, providers, theme));
        }
    }

    settings_card(
        "Provider connections",
        Some("Connect the subscription plans or API keys that your configured harnesses use."),
        Some(refresh_btn),
        body,
        theme,
    )
}

fn provider_targets_body(
    state: &AppState,
    providers: &ProviderStatusView,
    theme: &UsineTheme,
) -> El {
    if providers.targets.is_empty() {
        return empty_state(
            &icons::SPARKLES,
            "No credential targets configured",
            "Configure a worker target to manage model provider credentials.",
            None,
            theme,
        );
    }

    let mut content = col().key("instance-providers-targets").w_full().gap(16.0);

    for target in &providers.targets {
        content = content.child(provider_target_group(
            state,
            target,
            &providers.logins,
            theme,
        ));
    }

    content
}

fn provider_target_group(
    state: &AppState,
    target: &ProviderTargetView,
    logins: &[ProviderLoginView],
    theme: &UsineTheme,
) -> El {
    let safe_target = sanitize_key_segment(&target.target);
    let mut group = col()
        .key(format!("instance-provider-target-{safe_target}"))
        .w_full()
        .gap(12.0)
        .child(
            row()
                .w_full()
                .justify_between()
                .center_y()
                .gap(8.0)
                .child(
                    text(format!("Credentials stored on {}", target.label))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(
                    text(target.target.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0),
                ),
        );

    if let Some(err) = &target.error {
        group = group.child(
            Callout::danger()
                .role("alert")
                .title(format!("{} unreachable", target.label))
                .description(err.clone())
                .build(&theme.kit)
                .key(format!("instance-provider-target-err-{safe_target}")),
        );
        return group;
    }

    for entry in &target.providers {
        let matching_login = entry.accepts.login.as_deref().and_then(|login_provider| {
            logins
                .iter()
                .find(|l| l.target == target.target && l.provider == login_provider)
        });
        group = group.child(provider_entry_row(
            state,
            &target.target,
            entry,
            matching_login,
            theme,
        ));
    }

    group
}

fn provider_entry_row(
    state: &AppState,
    target_id: &str,
    entry: &ProviderEntryView,
    active_login: Option<&ProviderLoginView>,
    theme: &UsineTheme,
) -> El {
    let connected = entry.credential.is_some();
    let waiting = active_login.is_some_and(ProviderLoginView::is_in_progress);
    let input_key = format!("{target_id}::{}", entry.provider);
    let safe_key = sanitize_key_segment(&input_key);

    let (pill_label, pill_tone) = match entry.credential.as_deref() {
        Some("subscription") => ("Subscription", theme.colors.run_succeeded),
        Some("api-key") => ("API key", theme.colors.run_succeeded),
        Some(other) => (other, theme.colors.run_succeeded),
        None => ("Not connected", theme.colors.subtext0),
    };

    let mut title_row = row()
        .gap(8.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .children(entry.mark.as_ref().map(|mark| brand_mark_el(mark, theme)))
        .child(
            text(entry.label.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .child(status_pill(pill_label, pill_tone, theme));

    if entry.credential.as_deref() == Some("subscription") && entry.refreshable == Some(false) {
        title_row = title_row.child(status_pill("Manual refresh", theme.colors.warning, theme));
    }

    let mut actions = row().gap(6.0).center_y().flex_wrap().shrink_by(0.0);
    if let Some(login_provider) = &entry.accepts.login {
        let tgt = target_id.to_owned();
        let prov = login_provider.clone();
        let label = if connected {
            "Replace login"
        } else {
            "Connect"
        };
        actions = actions.child(
            Button::new(label)
                .icon(if connected {
                    &icons::REFRESH
                } else {
                    &icons::EXTERNAL
                })
                .variant(if connected {
                    ButtonVariant::Outline
                } else {
                    ButtonVariant::Contrast
                })
                .control_size(ControlSize::Small)
                .page_action(
                    format!("{label} · {} ({target_id})", entry.label),
                    !waiting,
                    move |s: &mut AppState| {
                        s.send(AppCommand::StartProviderLogin {
                            target: tgt.clone(),
                            provider: prov.clone(),
                        });
                    },
                )
                .build(&theme.kit)
                .key(format!("instance-prov-login-{safe_key}")),
        );
    }

    if connected {
        let tgt = target_id.to_owned();
        let prov = entry.provider.clone();
        actions = actions.child(
            Button::new("Disconnect")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .page_action(
                    format!("Disconnect · {} ({target_id})", entry.label),
                    !waiting,
                    move |s: &mut AppState| {
                        s.send(AppCommand::DisconnectProvider {
                            target: tgt.clone(),
                            provider: prov.clone(),
                        });
                    },
                )
                .build(&theme.kit)
                .key(format!("instance-prov-disconnect-{safe_key}")),
        );
    }

    let mut card = col()
        .key(format!("instance-prov-entry-{safe_key}"))
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.surface0.alpha(0.32))
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .w_full()
                .justify_between()
                .center_y()
                .flex_wrap()
                .gap(8.0)
                .child(title_row)
                .child(actions),
        );

    if entry.credential.as_deref() == Some("subscription") {
        let expires_str = match &entry.expires_at {
            Some(iso) => full_time_label(iso),
            None if entry.refreshable == Some(false) => "Not included with token".to_owned(),
            None => "Not reported".to_owned(),
        };
        let refresh_str = match &entry.last_refresh {
            Some(iso) => full_time_label(iso),
            None if entry.refreshable == Some(false) => "Not applicable".to_owned(),
            None => "Not reported".to_owned(),
        };
        card = card.child(
            row()
                .w_full()
                .gap(16.0)
                .flex_wrap()
                .child(
                    text(format!("Expires: {expires_str}"))
                        .font(theme.tabular_xs())
                        .color(theme.colors.subtext0),
                )
                .child(
                    text(format!("Last refresh: {refresh_str}"))
                        .font(theme.tabular_xs())
                        .color(theme.colors.subtext0),
                ),
        );
        if entry.refreshable == Some(false) {
            card = card.child(
                row()
                    .gap(6.0)
                    .center_y()
                    .child(icon(&icons::ALERT, 13.0).color(theme.colors.warning))
                    .child(
                        text("This subscription token cannot refresh automatically. Replace the login before it expires.")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.warning)
                            .wrap(),
                    ),
            );
        }
    }

    if let Some(err) = &entry.error {
        card = card.child(
            Callout::danger()
                .role("alert")
                .title("Provider error")
                .description(err.clone())
                .build(&theme.kit)
                .key(format!("instance-prov-err-{safe_key}")),
        );
    }

    if let Some(login) = active_login {
        card = card.child(provider_login_panel(state, login, theme));
    }

    if entry.accepts.api_key && !waiting {
        let edit_value = state.api_key_input(&input_key);
        let key_for_edit = input_key.clone();
        let key_for_submit = input_key.clone();
        let key_for_save = input_key.clone();
        let tgt_submit = target_id.to_owned();
        let prov_submit = entry.provider.clone();
        let tgt_save = target_id.to_owned();
        let prov_save = entry.provider.clone();
        let has_key_text = !edit_value.text.trim().is_empty();

        let key_input = TextInput::new(&edit_value)
            .placeholder("Paste API key…")
            .secure()
            .width(None)
            .on_edit(move |s: &mut AppState| s.api_key_input_mut(key_for_edit.clone()))
            .on_submit(move |s: &mut AppState, _| {
                let raw = s.api_key_input(&key_for_submit).text.trim().to_owned();
                if !raw.is_empty() {
                    s.api_key_inputs.remove(&key_for_submit);
                    s.send(AppCommand::SaveProviderKey {
                        target: tgt_submit.clone(),
                        provider: prov_submit.clone(),
                        key: raw,
                    });
                }
            })
            .build(&theme.kit)
            .key(format!("instance-prov-key-input-{safe_key}"));

        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(col().grow(1.0).shrink().min_w(0.0).child(key_input))
                .child(
                    Button::new("Save API key")
                        .icon(&icons::KEY)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Regular)
                        .disabled(!has_key_text)
                        .on_press(move |s: &mut AppState| {
                            let raw = s.api_key_input(&key_for_save).text.trim().to_owned();
                            if !raw.is_empty() {
                                s.api_key_inputs.remove(&key_for_save);
                                s.send(AppCommand::SaveProviderKey {
                                    target: tgt_save.clone(),
                                    provider: prov_save.clone(),
                                    key: raw,
                                });
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("instance-prov-key-save-{safe_key}")),
                ),
        );
    }

    card
}

fn provider_login_panel(state: &AppState, login: &ProviderLoginView, theme: &UsineTheme) -> El {
    let status = login.status();
    let safe_id = sanitize_key_segment(&login.id);
    let mut panel = col()
        .key(format!("instance-prov-login-panel-{safe_id}"))
        .w_full()
        .padding(12.0)
        .gap(12.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.mantle)
        .border(1.0, tone_border(theme.colors.mauve));

    match status {
        "starting" => {
            panel = panel.child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .gap(8.0)
                    .child(
                        row()
                            .gap(8.0)
                            .center_y()
                            .child(usine_mark_running_el(14.0, theme))
                            .child(
                                text("Starting…")
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.text),
                            ),
                    )
                    .child(cancel_login_button(&login.id, &safe_id, theme)),
            );
        }
        "authorizing" => {
            let mut top = row()
                .w_full()
                .justify_between()
                .center_y()
                .flex_wrap()
                .gap(8.0)
                .child(status_pill("Authorizing", theme.colors.run_active, theme));

            let mut link_actions = row().gap(8.0).center_y().flex_wrap();
            if let Some(url) = login.url().map(ToOwned::to_owned) {
                link_actions = link_actions.child(
                    Button::new("Open sign-in page")
                        .icon(&icons::EXTERNAL)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            open_external_url(s, &url, tx);
                        })
                        .build(&theme.kit)
                        .key(format!("instance-prov-login-open-{safe_id}")),
                );
            }
            link_actions = link_actions.child(cancel_login_button(&login.id, &safe_id, theme));
            top = top.child(link_actions);
            panel = panel.child(top);

            if let Some(device_code) = login.code().map(ToOwned::to_owned) {
                let copy_code = device_code.clone();
                panel = panel
                    .child(
                        row()
                            .w_full()
                            .px(8.0)
                            .py(8.0)
                            .gap(12.0)
                            .justify_between()
                            .center_y()
                            .radius(theme.kit.radius.xs)
                            .fill(theme.colors.crust)
                            .border(1.0, theme.colors.border_subtle)
                            .child(
                                row()
                                    .gap(8.0)
                                    .center_y()
                                    .child(
                                        text("Device code")
                                            .font(theme.kit.ty.small)
                                            .color(theme.colors.subtext0),
                                    )
                                    .child(
                                        text(device_code)
                                            .font(theme.mono_md())
                                            .color(theme.colors.mauve),
                                    ),
                            )
                            .child(
                                Button::new("Copy")
                                    .icon(&icons::COPY)
                                    .variant(ButtonVariant::Ghost)
                                    .control_size(ControlSize::Small)
                                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                                        tx.copy(copy_code.clone());
                                        s.push_toast("Copied device code", false);
                                    })
                                    .build(&theme.kit)
                                    .key(format!("instance-prov-code-copy-{safe_id}")),
                            ),
                    )
                    .child(
                        text("Enter this code in the browser page to complete sign-in.")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0),
                    );
            } else {
                // Dynamic code-paste flow: server expects operator to paste authorization code.
                let submit_id = login.id.clone();
                let submit_id_btn = login.id.clone();
                let has_code = !state.provider_code_input.text.trim().is_empty();
                panel = panel.child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(
                            col().grow(1.0).shrink().min_w(0.0).child(
                                TextInput::new(&state.provider_code_input)
                                    .placeholder("Paste authorization code…")
                                    .secure()
                                    .width(None)
                                    .on_edit(|s: &mut AppState| &mut s.provider_code_input)
                                    .on_submit(move |s: &mut AppState, _| {
                                        let code = s.provider_code_input.text.trim().to_owned();
                                        if !code.is_empty() {
                                            s.provider_code_input = TextEdit::default();
                                            s.send(AppCommand::SubmitProviderCode {
                                                id: submit_id.clone(),
                                                code,
                                            });
                                        }
                                    })
                                    .build(&theme.kit)
                                    .key(format!("instance-prov-code-paste-{safe_id}")),
                            ),
                        )
                        .child(
                            Button::new("Submit")
                                .variant(ButtonVariant::Contrast)
                                .control_size(ControlSize::Regular)
                                .disabled(!has_code)
                                .on_press(move |s: &mut AppState| {
                                    let code = s.provider_code_input.text.trim().to_owned();
                                    if !code.is_empty() {
                                        s.provider_code_input = TextEdit::default();
                                        s.send(AppCommand::SubmitProviderCode {
                                            id: submit_id_btn.clone(),
                                            code,
                                        });
                                    }
                                })
                                .build(&theme.kit)
                                .key(format!("instance-prov-code-submit-{safe_id}")),
                        ),
                );
            }
        }
        "failed" => {
            let msg = login
                .failure_message()
                .unwrap_or("Sign-in failed.")
                .to_owned();
            panel = panel.child(
                Callout::danger()
                    .role("alert")
                    .title("Sign-in failed")
                    .description(msg)
                    .build(&theme.kit)
                    .key(format!("instance-prov-login-fail-{safe_id}")),
            );
        }
        "cancelled" => {
            panel = panel.child(
                text("Sign-in cancelled. You can connect again anytime.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }
        "connected" => {
            panel = panel.child(status_pill("Connected", theme.colors.run_succeeded, theme));
        }
        other => {
            panel = panel.child(status_pill(other, theme.colors.subtext0, theme));
        }
    }

    panel
}

fn cancel_login_button(login_id: &str, safe_id: &str, theme: &UsineTheme) -> El {
    let cancel_id = login_id.to_owned();
    Button::new("Cancel")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut AppState| {
            s.send(AppCommand::CancelProviderLogin {
                id: cancel_id.clone(),
            });
        })
        .build(&theme.kit)
        .key(format!("instance-prov-login-cancel-{safe_id}"))
}
