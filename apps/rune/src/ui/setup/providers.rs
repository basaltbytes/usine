use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};

use usine_rune_core::api::types::{
    ProviderEntryView, ProviderLoginView, ProviderStatusView, ProviderTargetView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{empty_state, panel_card, section_heading, status_badge, surface_card};

use super::{
    action_row, callout_box, cancel_btn, inline_submit_row, open_url_btn, spread_row, title_text,
};

pub(super) fn providers_section(
    state: &AppState,
    providers: &ProviderStatusView,
    theme: &UsineTheme,
) -> El {
    let total = providers.targets.iter().map(|t| t.providers.len()).sum();
    let mut section = col()
        .key("setup-providers-section")
        .w_full()
        .gap(12.0)
        .child(section_heading(
            "Model connections",
            Some(total),
            None,
            theme,
        ));

    for login in &providers.logins {
        section = section.child(active_login_card(state, login, theme));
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

fn target_card(state: &AppState, target: &ProviderTargetView, theme: &UsineTheme) -> El {
    let mut card = panel_card(col(), theme)
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .key(format!("provider-target-{}", target.target))
        .child(
            spread_row()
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
        card = card.child(callout_box(
            Callout::danger(),
            "Target unavailable",
            err.clone(),
            format!("provider-target-err-{}", target.target),
            theme,
        ));
    }
    for entry in &target.providers {
        card = card.child(provider_entry_card(state, &target.target, entry, theme));
    }
    card
}

fn submit_provider_key(state: &mut AppState, input_key: &str, target: &str, provider: &str) {
    let raw = state.api_key_input(input_key).text.trim().to_owned();
    if !raw.is_empty() {
        state.api_key_inputs.remove(input_key);
        state.send(AppCommand::SaveProviderKey {
            target: target.to_owned(),
            provider: provider.to_owned(),
            key: raw,
        });
    }
}

fn submit_provider_code(state: &mut AppState, login_id: &str) {
    let code = state.provider_code_input.text.trim().to_owned();
    if !code.is_empty() {
        state.provider_code_input = TextEdit::default();
        state.send(AppCommand::SubmitProviderCode {
            id: login_id.to_owned(),
            code,
        });
    }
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

    let mut header_actions = row().gap(6.0).center_y();
    if let Some(login_label) = &entry.accepts.login {
        let (tgt, login_provider) = (target_id.to_owned(), login_label.clone());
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
        let (tgt, prov) = (target_id.to_owned(), entry.provider.clone());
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

    let badge = connected.then(|| status_badge("live", Some("Connected"), theme));
    let header = spread_row()
        .gap(8.0)
        .flex_wrap()
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(title_text(entry.label.clone(), theme))
                .children(badge),
        )
        .child(header_actions);

    let mut card = surface_card(col(), theme)
        .w_full()
        .padding(16.0)
        .gap(12.0)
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
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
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
        let (k_edit, k_submit, k_save) = (input_key.clone(), input_key.clone(), input_key.clone());
        let (t_submit, t_save) = (target_id.to_owned(), target_id.to_owned());
        let (p_submit, p_save) = (entry.provider.clone(), entry.provider.clone());
        let field = TextInput::new(&edit_value)
            .label(format!("{} API key", entry.label))
            .placeholder("Paste API key…")
            .secure()
            .width(None)
            .on_edit(move |s: &mut AppState| s.api_key_input_mut(k_edit.clone()))
            .on_submit(move |s: &mut AppState, _| {
                submit_provider_key(s, &k_submit, &t_submit, &p_submit)
            })
            .build(&theme.kit)
            .key(format!("prov-key-input-{input_key}"));
        card = card.child(inline_submit_row(
            field,
            "Save key",
            format!("prov-key-save-{input_key}"),
            move |s: &mut AppState| submit_provider_key(s, &k_save, &t_save, &p_save),
            theme,
        ));
    }
    card
}

fn active_login_card(state: &AppState, login: &ProviderLoginView, theme: &UsineTheme) -> El {
    let status = login.status();
    let (badge_tone, badge_label) = match status {
        "starting" => ("Waiting", "Starting"),
        "authorizing" => ("Waiting", "Authorizing"),
        "connected" => ("Succeeded", "Connected"),
        "failed" => ("Failed", "Failed"),
        "cancelled" => ("Canceled", "Cancelled"),
        other => ("Waiting", other),
    };

    let mut card = panel_card(col(), theme)
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .key(format!("provider-login-{}", login.id))
        .border(1.0, tone_border(theme.colors.mauve))
        .child(
            spread_row()
                .child(title_text(format!("Sign-in ({})", login.provider), theme))
                .child(status_badge(badge_tone, Some(badge_label), theme)),
        );
    if let Some(err_msg) = login.failure_message() {
        card = card.child(callout_box(
            Callout::danger(),
            "Sign-in failed",
            err_msg,
            format!("prov-login-error-{}", login.id),
            theme,
        ));
    }
    if let Some(code) = login.code() {
        card = card.child(
            text(format!("Verification code: {code}"))
                .font(theme.mono_sm())
                .color(theme.colors.mauve),
        );
    }

    let mut actions = action_row();
    if let Some(link) = login.url() {
        actions = actions.child(open_url_btn(
            "Open sign-in page",
            link.to_owned(),
            format!("prov-login-open-{}", login.id),
            theme,
        ));
    }
    actions = actions.child(cancel_btn(
        AppCommand::CancelProviderLogin {
            id: login.id.clone(),
        },
        format!("prov-login-cancel-{}", login.id),
        theme,
    ));
    card = card.child(actions);

    if status == "authorizing" {
        let (submit_id, submit_id_btn) = (login.id.clone(), login.id.clone());
        let code_input = TextInput::new(&state.provider_code_input)
            .label("Verification code")
            .placeholder("Paste verification code…")
            .width(None)
            .on_edit(|s: &mut AppState| &mut s.provider_code_input)
            .on_submit(move |s: &mut AppState, _| submit_provider_code(s, &submit_id))
            .build(&theme.kit)
            .key(format!("prov-code-input-{}", login.id));
        card = card.child(inline_submit_row(
            code_input,
            "Submit code",
            format!("prov-code-submit-{}", login.id),
            move |s: &mut AppState| submit_provider_code(s, &submit_id_btn),
            theme,
        ));
    }
    card
}
