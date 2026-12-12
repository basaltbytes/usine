//! Essential onboarding screen: GitHub personal identity, factory activation, and dynamic
//! provider connection cards rendered from `ProviderStatusView` (zero hardcoded provider names).

use rune::{El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::api::types::{
    ProviderEntryView, ProviderLoginView, ProviderStatusView, ProviderTargetView, SetupStateView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, open_external_url, page_scroll, panel_card, section_heading, status_badge,
    surface_card,
};
use crate::ui::stall::render_notice_action_button;

pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let setup = state.setup.as_ref();
    let can_activate = setup.is_some_and(SetupStateView::can_activate);

    let header = row()
        .key("setup-header")
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .flex_wrap()
        .child(
            col()
                .gap(4.0)
                .child(
                    row()
                        .gap(10.0)
                        .center_y()
                        .child(
                            text("Factory setup")
                                .font(theme.heading_xl())
                                .color(theme.colors.text),
                        )
                        .child(status_badge(
                            if can_activate { "live" } else { "Waiting" },
                            Some(if can_activate {
                                "Ready to activate"
                            } else {
                                "Setup required"
                            }),
                            theme,
                        )),
                )
                .child(
                    text("Connect a GitHub identity and model credentials so loops can run on your repositories.")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.subtext0)
                        .wrap(),
                ),
        )
        .child(
            Button::new("Activate factory")
                .icon(&icons::PLAY)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Large)
                .disabled(!can_activate)
                .on_press(|s: &mut AppState| s.send(AppCommand::ActivateSetup))
                .build(&theme.kit)
                .key("setup-activate-btn"),
        );

    let mut content = col()
        .key("setup-content")
        .child(header)
        .child(github_identity_section(setup, theme));

    if let Some(providers) = &state.providers {
        content = content.child(providers_section(state, providers, theme));
    } else {
        content = content.child(empty_state(
            &icons::SPARKLES,
            "Loading provider connections…",
            "Inspecting available credentials on your configured workers.",
            None,
            theme,
        ));
    }

    page_scroll("setup-scroll", content, theme)
}

fn github_identity_section(setup: Option<&SetupStateView>, theme: &UsineTheme) -> El {
    let mut card = panel_card(theme)
        .key("setup-github-card")
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(icon(&icons::SHIELD, 16.0).color(theme.colors.mauve))
                        .child(
                            text("GitHub identity")
                                .font(theme.heading_lg())
                                .color(theme.colors.text),
                        ),
                )
                .children(setup.map(|s| {
                    status_badge(
                        if s.can_use_personal() || s.can_activate() {
                            "live"
                        } else {
                            "Waiting"
                        },
                        Some(if s.can_use_personal() {
                            "Personal account detected"
                        } else if s.can_activate() {
                            "Configured"
                        } else {
                            "Action needed"
                        }),
                        theme,
                    )
                })),
        );

    if let Some(setup_view) = setup {
        if let Some(login) = setup_view.personal_login() {
            let source = setup_view.personal_source().unwrap_or("local credential");
            card = card.child(
                surface_card(theme)
                    .key("setup-personal-detected")
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .justify_between()
                            .gap(12.0)
                            .flex_wrap()
                            .child(
                                col()
                                    .gap(2.0)
                                    .child(
                                        text(format!("Personal GitHub account @{login}"))
                                            .font(theme.kit.ty.ui_medium)
                                            .color(theme.colors.text),
                                    )
                                    .child(
                                        text(format!("Detected from {source}"))
                                            .font(theme.kit.ty.small)
                                            .color(theme.colors.subtext0),
                                    ),
                            )
                            .child(
                                Button::new("Use personal GitHub account")
                                    .icon(&icons::CHECK)
                                    .variant(ButtonVariant::Contrast)
                                    .control_size(ControlSize::Regular)
                                    .disabled(!setup_view.can_use_personal())
                                    .on_press(|s: &mut AppState| {
                                        s.send(AppCommand::SaveSetupIdentity {
                                            identity: "personal".to_owned(),
                                        });
                                    })
                                    .build(&theme.kit)
                                    .key("setup-use-personal-btn"),
                            ),
                    ),
            );
        } else if let Some(msg) = setup_view.personal_unavailable_message() {
            card = card.child(
                Callout::warning()
                    .title("Personal GitHub account unavailable")
                    .description(msg.to_owned())
                    .build(&theme.kit)
                    .key("setup-personal-unavailable"),
            );
        } else if setup_view.is_repositories_state() {
            let problems = setup_view.problem_messages();
            let problem_actions: Vec<_> = setup_view
                .problem_notices()
                .into_iter()
                .flat_map(|n| n.actions)
                .collect();
            let description = if problems.is_empty() {
                if setup_view.can_activate() {
                    "GitHub identity is configured. No repositories are listed yet — activate the factory now, then add repositories anytime.".to_owned()
                } else {
                    "Complete sign-in before activating the factory.".to_owned()
                }
            } else {
                problems.join(" · ")
            };
            card = card.child(
                if setup_view.can_activate() && problems.is_empty() {
                    Callout::success()
                        .title("Identity configured")
                        .description(description)
                        .build(&theme.kit)
                        .key("setup-repositories-ready")
                } else {
                    Callout::warning()
                        .title("Repository setup")
                        .description(description)
                        .build(&theme.kit)
                        .key("setup-repositories-warning")
                },
            );
            if !problem_actions.is_empty() {
                let mut action_row = row().gap(8.0).center_y().flex_wrap();
                for (idx, action) in problem_actions.into_iter().enumerate() {
                    if let Some(btn) = render_notice_action_button(
                        action,
                        format!("setup-problem-action-{idx}"),
                        ControlSize::Small,
                        theme,
                    ) {
                        action_row = action_row.child(btn);
                    }
                }
                card = card.child(action_row);
            }
        } else if setup_view.can_activate() {
            card = card.child(
                Callout::success()
                    .title("GitHub identity ready")
                    .description("Click Activate factory above to start running loops.")
                    .build(&theme.kit)
                    .key("setup-identity-ready"),
            );
        }
    } else {
        card = card.child(
            text("Checking local GitHub credentials…")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        );
    }

    card
}

fn providers_section(
    state: &AppState,
    providers: &ProviderStatusView,
    theme: &UsineTheme,
) -> El {
    let mut section = col()
        .key("setup-providers-section")
        .w_full()
        .gap(14.0)
        .child(section_heading(
            "Model connections",
            Some(
                providers
                    .targets
                    .iter()
                    .map(|t| t.providers.len())
                    .sum(),
            ),
            None,
            theme,
        ));

    if !providers.logins.is_empty() {
        for login in &providers.logins {
            section = section.child(active_login_card(state, login, theme));
        }
    }

    if providers.targets.is_empty() {
        return section.child(empty_state(
            &icons::SPARKLES,
            "No credential targets found",
            "Configure a worker target to connect model credentials.",
            None,
            theme,
        ));
    }

    for target in &providers.targets {
        section = section.child(target_card(state, target, theme));
    }

    section
}

fn target_card(
    state: &AppState,
    target: &ProviderTargetView,
    theme: &UsineTheme,
) -> El {
    let mut card = panel_card(theme)
        .key(format!("provider-target-{}", target.target))
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .child(
                    text(target.label.clone())
                        .font(theme.kit.ty.body_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(target.target.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0),
                ),
        );

    if let Some(err) = &target.error {
        card = card.child(
            Callout::danger()
                .title("Target unavailable")
                .description(err.clone())
                .build(&theme.kit)
                .key(format!("provider-target-err-{}", target.target)),
        );
    }

    for entry in &target.providers {
        card = card.child(provider_entry_card(state, &target.target, entry, theme));
    }

    card
}

fn provider_entry_card(
    state: &AppState,
    target_id: &str,
    entry: &ProviderEntryView,
    theme: &UsineTheme,
) -> El {
    let connected = entry.credential.is_some();
    let input_key = format!("{target_id}::{}", entry.provider);
    let edit_value = state.api_key_input(&input_key);

    let mut header = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(8.0)
        .flex_wrap()
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text(entry.label.clone())
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                )
                .child(status_badge(
                    if connected { "live" } else { "paused" },
                    Some(if connected {
                        "Connected"
                    } else {
                        "Not connected"
                    }),
                    theme,
                )),
        );

    let mut header_actions = row().gap(6.0).center_y();
    if let Some(login_label) = &entry.accepts.login {
        let tgt = target_id.to_owned();
        let login_provider = login_label.clone();
        header_actions = header_actions.child(
            Button::new(format!("Sign in ({login_label})"))
                .icon(&icons::EXTERNAL)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.send(AppCommand::StartProviderLogin {
                        target: tgt.clone(),
                        provider: login_provider.clone(),
                    });
                })
                .build(&theme.kit)
                .key(format!("prov-login-{input_key}")),
        );
    }
    if connected {
        let tgt = target_id.to_owned();
        let prov = entry.provider.clone();
        header_actions = header_actions.child(
            Button::new("Disconnect")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.send(AppCommand::DisconnectProvider {
                        target: tgt.clone(),
                        provider: prov.clone(),
                    });
                })
                .build(&theme.kit)
                .key(format!("prov-disconnect-{input_key}")),
        );
    }
    header = header.child(header_actions);

    let mut card = surface_card(theme)
        .key(format!("provider-entry-{input_key}"))
        .child(header);

    if let Some(cred) = &entry.credential {
        let detail = match &entry.expires_at {
            Some(exp) => format!("Credential: {cred} · expires {exp}"),
            None => format!("Credential: {cred}"),
        };
        card = card.child(
            text(detail)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }

    if let Some(err) = &entry.error {
        card = card.child(
            text(err.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap()
                .w_full(),
        );
    }

    if entry.accepts.api_key {
        let key_for_edit = input_key.clone();
        let key_for_save = input_key.clone();
        let tgt = target_id.to_owned();
        let prov = entry.provider.clone();
        let key_for_submit = input_key.clone();
        let tgt_submit = target_id.to_owned();
        let prov_submit = entry.provider.clone();

        let field = TextInput::new(&edit_value)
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
            .key(format!("prov-key-input-{input_key}"));

        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(col().grow(1.0).shrink().min_w(0.0).child(field))
                .child(
                    Button::new("Save key")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press(move |s: &mut AppState| {
                            let raw = s.api_key_input(&key_for_save).text.trim().to_owned();
                            if !raw.is_empty() {
                                s.api_key_inputs.remove(&key_for_save);
                                s.send(AppCommand::SaveProviderKey {
                                    target: tgt.clone(),
                                    provider: prov.clone(),
                                    key: raw,
                                });
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("prov-key-save-{input_key}")),
                ),
        );
    }

    card
}

fn active_login_card(
    state: &AppState,
    login: &ProviderLoginView,
    theme: &UsineTheme,
) -> El {
    let status = login.status();
    let url = login.url().map(ToOwned::to_owned);
    let user_code = login.code().map(ToOwned::to_owned);
    let failure_message = login.failure_message().map(ToOwned::to_owned);
    let wants_code = status == "authorizing";
    let (badge_tone, badge_label) = match status {
        "starting" => ("Waiting", "Starting"),
        "authorizing" => ("Waiting", "Authorizing"),
        "connected" => ("Succeeded", "Connected"),
        "failed" => ("Failed", "Failed"),
        "cancelled" => ("Canceled", "Cancelled"),
        other => ("Waiting", other),
    };

    let mut card = surface_card(theme)
        .key(format!("provider-login-{}", login.id))
        .border(1.0, theme.colors.mauve.alpha(0.45))
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .child(
                    text(format!("Sign-in ({})", login.provider))
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                )
                .child(status_badge(badge_tone, Some(badge_label), theme)),
        );

    if let Some(err_msg) = failure_message {
        card = card.child(
            Callout::danger()
                .title("Sign-in failed")
                .description(err_msg)
                .build(&theme.kit)
                .key(format!("prov-login-error-{}", login.id)),
        );
    }

    if let Some(code) = user_code {
        card = card.child(
            text(format!("Verification code: {code}"))
                .font(theme.mono_sm())
                .color(theme.colors.mauve),
        );
    }

    let mut actions = row().gap(8.0).center_y().flex_wrap();
    if let Some(link) = url {
        actions = actions.child(
            Button::new("Open sign-in page")
                .icon(&icons::EXTERNAL)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &link, tx);
                })
                .build(&theme.kit)
                .key(format!("prov-login-open-{}", login.id)),
        );
    }

    let cancel_id = login.id.clone();
    actions = actions.child(
        Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut AppState| {
                s.send(AppCommand::CancelProviderLogin {
                    id: cancel_id.clone(),
                });
            })
            .build(&theme.kit)
            .key(format!("prov-login-cancel-{}", login.id)),
    );
    card = card.child(actions);

    if wants_code {
        let submit_id = login.id.clone();
        let submit_id_btn = login.id.clone();
        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    col().grow(1.0).shrink().min_w(0.0).child(
                        TextInput::new(&state.provider_code_input)
                            .placeholder("Paste verification code…")
                            .width(None)
                            .on_edit(|s: &mut AppState| &mut s.provider_code_input)
                            .on_submit(move |s: &mut AppState, _| {
                                let code = s.provider_code_input.text.trim().to_owned();
                                if !code.is_empty() {
                                    s.provider_code_input = rune::TextEdit::default();
                                    s.send(AppCommand::SubmitProviderCode {
                                        id: submit_id.clone(),
                                        code,
                                    });
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("prov-code-input-{}", login.id)),
                    ),
                )
                .child(
                    Button::new("Submit code")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press(move |s: &mut AppState| {
                            let code = s.provider_code_input.text.trim().to_owned();
                            if !code.is_empty() {
                                s.provider_code_input = rune::TextEdit::default();
                                s.send(AppCommand::SubmitProviderCode {
                                    id: submit_id_btn.clone(),
                                    code,
                                });
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("prov-code-submit-{}", login.id)),
                ),
        );
    }

    card
}
