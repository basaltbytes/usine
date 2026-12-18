//! Essential onboarding screen: GitHub App creation, personal identity, installation guidance,
//! first-member enrolment, factory activation, and dynamic provider connection cards rendered
//! from `ProviderStatusView` (zero hardcoded provider names).

use rune::{El, Icon, TextEdit, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::{
    ProviderEntryView, ProviderLoginView, ProviderStatusView, ProviderTargetView, SetupStateView,
};
use usine_rune_core::commands::{AppCommand, BrowserAuthState, SetupManifestState};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, open_external_url, page_scroll, panel_card, section_heading, status_badge,
};
use crate::ui::stall::render_notice_action_button;

mod recovery;

const MAX_GITHUB_APP_NAME_CHARS: usize = 34;

pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let setup = state.setup.as_ref();
    let can_activate = setup.is_some_and(SetupStateView::can_activate);
    let subtitle = text(
        "Connect a GitHub identity and model credentials so loops can run on your repositories.",
    )
    .font(theme.kit.ty.ui)
    .color(theme.colors.subtext0)
    .wrap()
    .w_full();
    let activate_btn = Button::new("Activate factory")
        .icon(&icons::PLAY)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Large)
        .disabled(!can_activate || state.entity_editor.dirty || state.entity_editor.saving)
        .on_press(|s: &mut AppState| s.send(AppCommand::ActivateSetup))
        .build(&theme.kit)
        .shrink_by(0.0)
        .key("setup-activate-btn");
    let header = spread_row()
        .key("setup-header")
        .gap(12.0)
        .flex_wrap()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(220.0)
                .gap(4.0)
                .child(
                    text("Factory setup")
                        .font(theme.heading_xl())
                        .color(theme.colors.text),
                )
                .child(subtitle),
        )
        .child(activate_btn);

    let providers = match &state.providers {
        Some(p) => providers_section(state, p, theme),
        None => empty_state(
            &icons::SPARKLES,
            "Loading provider connections…",
            "Inspecting available credentials on your configured workers.",
            None,
            theme,
        ),
    };
    let content = col()
        .key("setup-content")
        .child(header)
        .child(github_identity_section(state, setup, theme))
        .children(setup.and_then(|view| recovery::replace(state, view, theme)))
        .children(can_activate.then(|| recovery::supervisor(state, theme)))
        .child(providers);
    page_scroll("setup-scroll", content, theme)
}

fn spread_row() -> El {
    row().w_full().center_y().justify_between()
}

fn action_row() -> El {
    row().gap(8.0).center_y().flex_wrap()
}

fn title_text(label: impl Into<String>, theme: &UsineTheme) -> El {
    text(label.into()).font(theme.kit.ty.ui_medium).color(theme.colors.text)
}

fn muted_small(msg: impl Into<String>, theme: &UsineTheme) -> El {
    text(msg.into()).font(theme.kit.ty.small).color(theme.colors.subtext0).wrap().w_full()
}

fn callout_box(callout: Callout, title: &str, desc: impl Into<String>, key: impl Into<String>, theme: &UsineTheme) -> El {
    callout.title(title).description(desc).build(&theme.kit).key(key.into())
}

fn primary_btn(
    label: &str,
    glyph: &'static Icon,
    key: impl Into<String>,
    disabled: bool,
    on_press: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    Button::new(label)
        .icon(glyph)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .disabled(disabled)
        .on_press(on_press)
        .build(&theme.kit)
        .key(key.into())
}

fn open_url_btn(label: &str, url: String, key: impl Into<String>, theme: &UsineTheme) -> El {
    Button::new(label)
        .icon(&icons::EXTERNAL)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
        .build(&theme.kit)
        .key(key.into())
}

fn cancel_btn(cmd: AppCommand, key: impl Into<String>, theme: &UsineTheme) -> El {
    Button::new("Cancel")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .on_press(move |s: &mut AppState| s.send(cmd.clone()))
        .build(&theme.kit)
        .key(key.into())
}

fn nested_card(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
}

fn inline_submit_row(
    input: El,
    btn_label: &str,
    btn_key: String,
    on_press: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let btn = Button::new(btn_label)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(on_press)
        .build(&theme.kit)
        .shrink_by(0.0)
        .key(btn_key);
    row().w_full().gap(8.0).center_y().child(col().grow(1.0).shrink().min_w(0.0).child(input)).child(btn)
}

fn github_identity_section(state: &AppState, setup: Option<&SetupStateView>, theme: &UsineTheme) -> El {
    let badge = setup
        .filter(|s| s.can_activate())
        .map(|_| status_badge("live", Some("Configured"), theme));
    let heading = row()
        .gap(8.0)
        .center_y()
        .child(icon(&icons::SHIELD, 16.0).color(theme.colors.mauve).a11y_hidden())
        .child(text("GitHub identity").font(theme.heading_lg()).color(theme.colors.text));
    let mut card = panel_card(theme)
        .key("setup-github-card")
        .child(spread_row().gap(8.0).flex_wrap().child(heading).children(badge));

    let Some(setup_view) = setup else {
        return card.child(text("Checking local GitHub credentials…").font(theme.kit.ty.ui).color(theme.colors.subtext0));
    };

    match setup_view.tag() {
        "NoApp" => {
            if setup_view.replaced() {
                card = card.child(muted_small(
                    "Previous GitHub App credentials were set aside. Create a new App or switch to your personal GitHub account.",
                    theme,
                ));
            }
            card = card.child(create_app_card(state, setup_view, theme)).child(recovery::restore(state, theme));
            append_personal_identity(card, state, setup_view, theme)
        }
        "PersonalReady" | "PersonalUnavailable" => append_personal_identity(card, state, setup_view, theme),
        "NeedsInstallation" => append_needs_installation(card, setup_view, theme),
        "Repositories" => append_repositories_state(card, state, setup_view, theme),
        "MissingKey" => {
            let msg = setup_view
                .raw
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("GitHub App credentials are missing or cannot be loaded.");
            card.child(callout_box(Callout::danger().role("alert"), "GitHub App credentials missing", msg, "setup-missing-key", theme)).child(recovery::restore(state, theme)).child(create_app_card(state, setup_view, theme))
        }
        "Ready" => {
            card = card.child(
                muted_small("Click Activate factory above to start running loops.", theme)
                    .key("setup-identity-ready"),
            );
            append_problem_warning(card, setup_view, "GitHub App access", "setup-ready-problems", ControlSize::Small, theme)
        }
        _ if setup_view.can_activate() => card.child(
            muted_small("Click Activate factory above to start running loops.", theme)
                .key("setup-identity-ready"),
        ),
        _ => append_problem_warning(card, setup_view, "GitHub setup", "setup-unknown-problems", ControlSize::Small, theme),
    }
}

fn submit_setup_manifest(state: &mut AppState) {
    let raw_name = state.setup_app_name.text.trim();
    if raw_name.chars().count() > MAX_GITHUB_APP_NAME_CHARS {
        return;
    }
    let name = if raw_name.is_empty() { "usine" } else { raw_name }.to_owned();
    let raw_org = state.setup_app_org.text.trim();
    let organization = (!raw_org.is_empty()).then(|| raw_org.to_owned());
    state.send(AppCommand::StartSetupManifest { name, organization });
}

fn labeled_input(label: &str, hint: Option<&str>, is_error: bool, input: El, theme: &UsineTheme) -> El {
    let mut block = col()
        .w_full()
        .gap(4.0)
        .child(text(label.to_owned()).font(theme.kit.ty.small_medium).color(theme.colors.subtext1))
        .child(input);
    if let Some(msg) = hint {
        let color = if is_error { theme.colors.run_failed } else { theme.colors.subtext0 };
        block = block.child(text(msg.to_owned()).font(theme.kit.ty.small).color(color).wrap().w_full());
    }
    block
}

fn create_app_card(state: &AppState, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    let mut card = nested_card(theme)
        .key("setup-create-app-card")
        .child(title_text("Create GitHub App", theme))
        .child(muted_small(
            "Act on GitHub as a dedicated bot account with short-lived per-repository tokens.",
            theme,
        ));

    match &state.setup_manifest {
        SetupManifestState::Idle | SetupManifestState::Failed { .. } => {
            if let SetupManifestState::Failed { message } = &state.setup_manifest {
                card = card.child(callout_box(
                    Callout::danger().role("alert"),
                    "GitHub App creation failed",
                    message.clone(),
                    "setup-manifest-error",
                    theme,
                ));
            }
            let too_long = state.setup_app_name.text.trim().chars().count() > MAX_GITHUB_APP_NAME_CHARS;
            let name_input = TextInput::new(&state.setup_app_name)
                .label("GitHub App name")
                .placeholder("usine")
                .max_len(MAX_GITHUB_APP_NAME_CHARS)
                .width(None)
                .invalid(too_long)
                .on_edit(|s: &mut AppState| &mut s.setup_app_name)
                .on_submit(|s: &mut AppState, _| submit_setup_manifest(s))
                .build(&theme.kit)
                .key("setup-app-name-input");
            let org_hint = setup_view
                .owners()
                .into_iter()
                .find(|o| o.account_type.eq_ignore_ascii_case("organization"))
                .map(|o| format!("Registry repositories belong to organization {}.", o.login))
                .unwrap_or_else(|| "Leave blank to create the App on your personal account.".to_owned());
            let org_input = TextInput::new(&state.setup_app_org)
                .label("GitHub organization")
                .placeholder("Optional GitHub organization")
                .width(None)
                .on_edit(|s: &mut AppState| &mut s.setup_app_org)
                .on_submit(|s: &mut AppState, _| submit_setup_manifest(s))
                .build(&theme.kit)
                .key("setup-app-org-input");
            let create_btn = primary_btn("Create GitHub App", &icons::EXTERNAL, "setup-create-app-btn", too_long, submit_setup_manifest, theme);
            card.child(labeled_input(
                "GitHub App name",
                too_long.then_some("App name must be 34 characters or fewer."),
                too_long,
                name_input,
                theme,
            ))
            .child(labeled_input("GitHub organization", Some(&org_hint), false, org_input, theme))
            .child(row().child(create_btn))
        }
        SetupManifestState::Submitting => card
            .child(text("Preparing GitHub App manifest…").font(theme.kit.ty.ui).color(theme.colors.subtext0).wrap().w_full())
            .child(row().child(primary_btn("Create GitHub App", &icons::EXTERNAL, "setup-create-app-btn", true, |_| {}, theme))),
        SetupManifestState::Waiting { start_url, .. } => card.child(
            col()
                .key("setup-manifest-waiting")
                .w_full()
                .padding(12.0)
                .gap(8.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.surface0.alpha(0.35))
                .border(1.0, theme.colors.mauve.alpha(0.35))
                .child(title_text("Waiting for GitHub", theme))
                .child(muted_small(
                    "Finish creating the GitHub App in your browser. This screen checks automatically every 2 seconds.",
                    theme,
                ))
                .child(
                    action_row()
                        .child(open_url_btn("Open again", start_url.clone(), "setup-manifest-open-again-btn", theme))
                        .child(cancel_btn(AppCommand::CancelSetupManifest, "setup-manifest-cancel-btn", theme)),
                ),
        ),
        SetupManifestState::Expired { message } => card
            .child(callout_box(Callout::warning(), "GitHub App creation expired", message.clone(), "setup-manifest-expired", theme))
            .child(row().child(primary_btn(
                "Start again",
                &icons::REFRESH,
                "setup-manifest-restart-btn",
                false,
                |s: &mut AppState| {
                    s.setup_manifest = SetupManifestState::Idle;
                    s.send(AppCommand::CancelSetupManifest);
                },
                theme,
            ))),
    }
}

fn append_personal_identity(mut card: El, state: &AppState, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    if let Some(login) = setup_view.personal_login() {
        let source = setup_view.personal_source().unwrap_or("local credential");
        let summary = col()
            .gap(2.0)
            .child(title_text(format!("Personal GitHub account @{login}"), theme))
            .child(text(format!("Detected from {source}")).font(theme.kit.ty.small).color(theme.colors.subtext0));
        let use_btn = primary_btn(
            "Use personal GitHub account",
            &icons::CHECK,
            "setup-use-personal-btn",
            !setup_view.can_use_personal(),
            |s: &mut AppState| s.send(AppCommand::SaveSetupIdentity { identity: "personal".to_owned() }),
            theme,
        );
        card = card.child(
            nested_card(theme)
                .key("setup-personal-detected")
                .child(spread_row().gap(12.0).flex_wrap().child(summary).child(use_btn)),
        );
    } else if let Some(msg) = setup_view.personal_unavailable_message() {
        card = card.child(callout_box(Callout::warning(), "Personal GitHub account unavailable", msg, "setup-personal-unavailable", theme));
    } else if let Some(personal) = setup_view.personal()
        && personal.get("_tag").and_then(Value::as_str) == Some("PersonalNotLocal")
    {
        let detail = match (personal.get("worker").and_then(Value::as_str), personal.get("kind").and_then(Value::as_str)) {
            (Some(w), Some(k)) => format!("Personal GitHub identity requires all workers to be local. Worker {w} is {k}."),
            _ => "Personal GitHub identity requires all workers to be local.".to_owned(),
        };
        card = card.child(callout_box(Callout::neutral(), "Personal GitHub account unavailable", detail, "setup-personal-not-local", theme));
    }

    if let Some(refused) = state.setup_identity_refusal.as_deref()
        && !refused.is_empty()
    {
        let lines = refused.iter().enumerate().map(|(idx, repo)| {
            text(format!("{}: {}", repo.repository, repo.message))
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap()
                .w_full()
                .key(format!("setup-identity-refusal-item-{idx}"))
        });
        card = card.child(
            Callout::danger()
                .role("alert")
                .title("Personal GitHub account refused")
                .children(lines)
                .build(&theme.kit)
                .key("setup-identity-refusal"),
        );
    }
    card
}

fn append_needs_installation(mut card: El, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    let problems = setup_view.problem_messages();
    let description = if problems.is_empty() {
        "The GitHub App credentials are saved. Install the App on the account that owns your repositories.".to_owned()
    } else {
        problems.join(" · ")
    };
    card = card
        .child(callout_box(Callout::warning(), "Install your GitHub App", description, "setup-needs-installation", theme))
        .children(render_problem_actions(setup_view, ControlSize::Regular, theme));
    card.child(
        title_text("After you install the App on GitHub, return to this window.", theme)
            .wrap()
            .w_full()
            .key("setup-install-return-hint"),
    )
    .child(muted_small("Checking installation status automatically…", theme).key("setup-install-polling-status"))
}

fn append_repositories_state(mut card: El, state: &AppState, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    if setup_view.needs_sign_in() {
        card = card.child(first_member_card(state, setup_view, theme));
    } else if setup_view.can_activate() && setup_view.problem_messages().is_empty() {
        return card
            .child(callout_box(
                Callout::success(),
                "Identity configured",
                "GitHub identity is configured. No repositories are listed yet — activate the factory now, then add repositories anytime.",
                "setup-repositories-ready",
                theme,
            ))
            .children(render_problem_actions(setup_view, ControlSize::Small, theme));
    }
    append_problem_warning(card, setup_view, "Repository setup", "setup-repositories-warning", ControlSize::Small, theme)
}

fn first_member_card(state: &AppState, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    let mut card = nested_card(theme)
        .key("setup-first-member-card")
        .child(title_text("Enroll first member", theme))
        .child(muted_small("Sign in with GitHub through this App to become the instance's first admin.", theme));
    if setup_view.raw.get("github").and_then(Value::as_bool) == Some(false) {
        card = card.child(callout_box(
            Callout::warning(),
            "GitHub sign-in unavailable",
            "Configure the GitHub App client ID and secret to enable sign-in.",
            "setup-member-signin-unavailable",
            theme,
        ));
    }
    let start_signin = || {
        row().child(primary_btn(
            "Sign in with GitHub",
            &icons::EXTERNAL,
            "setup-member-signin-btn",
            false,
            |s: &mut AppState| s.send(AppCommand::StartSetupMemberSignIn),
            theme,
        ))
    };

    match &state.browser_auth {
        BrowserAuthState::Waiting { authorize_url, enrolling_first_member: true, .. } => card
            .child(title_text("Waiting for the browser", theme))
            .child(
                action_row()
                    .child(open_url_btn("Open again", authorize_url.clone(), "setup-member-signin-open-again-btn", theme))
                    .child(cancel_btn(AppCommand::CancelBrowserSignIn, "setup-member-signin-cancel-btn", theme)),
            ),
        BrowserAuthState::Starting { .. } | BrowserAuthState::Exchanging { .. } => card
            .child(text("Signing in with GitHub…").font(theme.kit.ty.ui).color(theme.colors.subtext0))
            .child(row().child(cancel_btn(AppCommand::CancelBrowserSignIn, "setup-member-signin-cancel-btn", theme))),
        BrowserAuthState::Failed { message, .. } => card
            .child(callout_box(Callout::danger().role("alert"), "Sign-in failed", message.clone(), "setup-member-signin-error", theme))
            .child(start_signin()),
        _ => card.child(start_signin()),
    }
}

fn append_problem_warning(
    mut card: El,
    setup_view: &SetupStateView,
    title: &str,
    callout_key: &str,
    action_size: ControlSize,
    theme: &UsineTheme,
) -> El {
    let problems = setup_view.problem_messages();
    if !problems.is_empty() {
        card = card.child(callout_box(Callout::warning(), title, problems.join(" · "), callout_key, theme));
    }
    card.children(render_problem_actions(setup_view, action_size, theme))
}

fn render_problem_actions(setup_view: &SetupStateView, size: ControlSize, theme: &UsineTheme) -> Option<El> {
    let actions: Vec<_> = setup_view.problem_notices().into_iter().flat_map(|n| n.actions).collect();
    if actions.is_empty() {
        return None;
    }
    let mut row_el = action_row();
    for (idx, action) in actions.into_iter().enumerate() {
        if let Some(btn) = render_notice_action_button(action, format!("setup-problem-action-{idx}"), size, theme) {
            row_el = row_el.child(btn);
        }
    }
    Some(row_el)
}

fn providers_section(state: &AppState, providers: &ProviderStatusView, theme: &UsineTheme) -> El {
    let total = providers.targets.iter().map(|t| t.providers.len()).sum();
    let mut section = col()
        .key("setup-providers-section")
        .w_full()
        .gap(14.0)
        .child(section_heading("Model connections", Some(total), None, theme));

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
    let mut card = panel_card(theme).key(format!("provider-target-{}", target.target)).child(
        spread_row()
            .child(text(target.label.clone()).font(theme.kit.ty.body_medium).color(theme.colors.text))
            .child(text(target.target.clone()).font(theme.mono_sm()).color(theme.colors.overlay0)),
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
        state.send(AppCommand::SubmitProviderCode { id: login_id.to_owned(), code });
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
                    s.send(AppCommand::StartProviderLogin { target: tgt.clone(), provider: login_provider.clone() });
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
                    s.send(AppCommand::DisconnectProvider { target: tgt.clone(), provider: prov.clone() });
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

    let mut card = nested_card(theme).key(format!("provider-entry-{input_key}")).child(header);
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
        card = card.child(text(err.clone()).font(theme.kit.ty.small).color(theme.colors.run_failed).wrap().w_full());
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
            .on_submit(move |s: &mut AppState, _| submit_provider_key(s, &k_submit, &t_submit, &p_submit))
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

    let mut card = panel_card(theme)
        .key(format!("provider-login-{}", login.id))
        .border(1.0, theme.colors.mauve.alpha(0.45))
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
        card = card.child(text(format!("Verification code: {code}")).font(theme.mono_sm()).color(theme.colors.mauve));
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
        AppCommand::CancelProviderLogin { id: login.id.clone() },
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::{Value, json};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{SetupIdentityRefusedRepo, SetupStateView};
    use usine_rune_core::commands::{AppCommand, BackendEvent, BrowserAuthState, SetupManifestState};

    use super::view;
    use crate::state::AppState;

    const INTERACTIVE_ROLES: &[&str] = &[
        "button",
        "default-button",
        "text-input",
        "multiline-text-input",
        "search-input",
        "password-input",
        "switch",
        "check-box",
    ];

    fn setup_harness_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        col()
            .w_full()
            .h_full()
            .fill(state.theme.colors.base)
            .child(view(state, &state.theme))
    }

    fn build_setup_runtime(
        configure: impl FnOnce(&mut AppState),
    ) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-setup-test"), Some(tx));
        state.mark_scene_fixture();
        configure(&mut state);

        let mut rt = Runtime::new(state, setup_harness_view, (1200.0, 960.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    }

    fn click(rt: &mut Runtime<AppState>, key: &str) {
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("expected element with key `{key}` to be mounted"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }

    fn visible_texts(rt: &Runtime<AppState>) -> Vec<String> {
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

    fn collect_unlabeled_interactive(node: &Value, out: &mut Vec<String>) {
        let role = node.get("role").and_then(Value::as_str).unwrap_or("");
        if INTERACTIVE_ROLES.contains(&role) {
            let name = node
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if name.is_empty() {
                let key = node.get("key").and_then(Value::as_str).unwrap_or("");
                out.push(format!("role={role} key={key:?}"));
            }
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for child in children {
                collect_unlabeled_interactive(child, out);
            }
        }
    }

    fn find_a11y<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
        if node.get("key").and_then(Value::as_str) == Some(key) {
            return Some(node);
        }
        node.get("children")
            .and_then(Value::as_array)?
            .iter()
            .find_map(|child| find_a11y(child, key))
    }

    fn assert_setup_invariants(rt: &Runtime<AppState>, context: &str) {
        assert_eq!(rt.paint_keep_mismatches(), 0, "{context}: PaintKeep mismatches");
        assert!(
            rt.live_only_warnings().is_empty(),
            "{context}: live_only warnings: {:?}",
            rt.live_only_warnings()
        );
        let tree = rt.accessibility_json();
        let mut unlabeled = Vec::new();
        collect_unlabeled_interactive(&tree, &mut unlabeled);
        assert!(
            unlabeled.is_empty(),
            "{context}: found unlabeled interactive control(s): {unlabeled:?}"
        );
    }

    #[test]
    fn supervisor_setup_saves_the_chosen_brain_without_changing_other_settings() {
        use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationEntityView};
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView { raw: json!({"_tag":"Ready"}) });
            s.capabilities.supervisor_harnesses = vec!["local".into(), "remote".into()];
            s.capabilities.efforts = vec!["medium".into(), "high".into()];
            let ed = &mut s.entity_editor;
            ed.open_for("settings", "instance", true);
            ed.loading = false;
            ed.form_value = json!({"settings":{"ci_poll_interval":90}});
            ed.entity = Some(ConfigurationEntityView {
                key: ConfigurationEntityKey::new("settings", "instance"),
                number: 9, value: ed.form_value.clone(), text: String::new(),
                quarantine: None, can: None,
            });
        });
        click(&mut rt, "instance-supervisor-enabled");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click("instance-supervisor-harness-remote");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.entity_editor.form_value["settings"]["supervisor"]["harness"], "remote");
        click(&mut rt, "instance-supervisor-effort-high");
        click(&mut rt, "instance-field-settings.supervisor.model");
        rt.paste("  model-a  ");
        click(&mut rt, "setup-activate-btn");
        assert!(rx.try_recv().is_err(), "unsaved supervisor settings must block activation");
        click(&mut rt, "entity-save-settings-instance");
        let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
            panic!("expected supervisor settings save");
        };
        assert_eq!(replacement.expected, 9);
        assert_eq!(replacement.value.unwrap(), json!({"version": 2, "settings":{
            "web_pages":"all", "upgrade_channel":"latest", "upgrade_mode":"propose",
            "ci_poll_interval":90,
            "supervisor":{"harness":"remote","model":"model-a","effort":"high"}
        }}));
    }

    #[test]
    fn missing_key_restores_file_contents_and_clears_the_secret() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView { raw: json!({"_tag":"MissingKey"}) });
            s.setup_credentials = TextEdit::new("saved credentials");
        });
        click(&mut rt, "setup-restore");
        assert!(matches!(rx.try_recv().unwrap(), AppCommand::RestoreSetup { credentials }
            if credentials == "saved credentials"));
        assert!(rt.state.setup_credentials.text.is_empty());
    }

    #[test]
    fn leaving_recovery_clears_credentials_even_when_they_were_never_submitted() {
        let (mut rt, _rx) = build_setup_runtime(|s| {
            s.setup = Some(no_app_setup());
            s.setup_credentials = TextEdit::new("unsent private key");
        });
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::SetupLoaded {
                    setup: SetupStateView { raw: json!({"_tag": "Ready"}) },
                    providers: None,
                },
                tx,
            );
        });
        assert!(rt.state.setup_credentials.text.is_empty());
    }

    #[test]
    fn rejected_app_requires_confirmation_before_replacement() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView { raw: json!({"_tag":"NeedsInstallation",
                "problems":[{"_tag":"AppCredentialsRejected"}]}) });
        });
        click(&mut rt, "setup-replace");
        assert!(rx.try_recv().is_err());
        click(&mut rt, "setup-confirm-replace");
        assert!(matches!(rx.try_recv().unwrap(), AppCommand::ReplaceSetupApp));
    }

    fn no_app_setup() -> SetupStateView {
        SetupStateView {
            raw: json!({
                "_tag": "NoApp",
                "owners": [{ "login": "acme", "type": "Organization" }],
                "repositories": ["acme/core"],
                "replaced": false,
                "personal": {
                    "_tag": "PersonalReady",
                    "login": "alice",
                    "source": "gh",
                    "workflows": "granted"
                }
            }),
        }
    }

    #[test]
    fn no_app_form_submits_trimmed_manifest_and_defaults_empty_name() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(no_app_setup());
            s.setup_app_name = TextEdit::new("  acme-bot  ");
            s.setup_app_org = TextEdit::new("  acme-org  ");
        });

        assert!(rt.find("setup-create-app-card").is_some());
        assert!(rt.find("setup-app-name-input").is_some());
        assert!(rt.find("setup-app-org-input").is_some());
        assert_setup_invariants(&rt, "NoApp form");

        click(&mut rt, "setup-create-app-btn");
        let cmd = rx.try_recv().expect("StartSetupManifest command");
        assert!(
            matches!(
                cmd,
                AppCommand::StartSetupManifest {
                    ref name,
                    organization: Some(ref org)
                } if name == "acme-bot" && org == "acme-org"
            ),
            "expected trimmed StartSetupManifest, got {cmd:?}"
        );

        // Blank name defaults to "usine" and blank org trims to None.
        rt.state.setup_app_name = TextEdit::new("   ");
        rt.state.setup_app_org = TextEdit::new("   ");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        click(&mut rt, "setup-create-app-btn");
        let cmd_default = rx.try_recv().expect("default StartSetupManifest command");
        assert!(
            matches!(
                cmd_default,
                AppCommand::StartSetupManifest {
                    ref name,
                    organization: None
                } if name == "usine"
            ),
            "expected default StartSetupManifest, got {cmd_default:?}"
        );

        // Overlong name (>34 chars) disables submit.
        rt.state.setup_app_name = TextEdit::new("a".repeat(35));
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        click(&mut rt, "setup-create-app-btn");
        assert!(
            rx.try_recv().is_err(),
            "names over 34 characters must not dispatch StartSetupManifest"
        );
    }

    #[test]
    fn manifest_submitting_and_waiting_open_again_and_cancel() {
        let start_url = "https://127.0.0.1:4190/api/setup/manifest/start/tok-1".to_owned();
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(no_app_setup());
            s.setup_manifest = SetupManifestState::Submitting;
        });

        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "Preparing GitHub App manifest…"));
        assert_setup_invariants(&rt, "Manifest Submitting");
        click(&mut rt, "setup-create-app-btn");
        assert!(
            rx.try_recv().is_err(),
            "disabled button during Submitting must not emit StartSetupManifest"
        );

        rt.state.setup_manifest = SetupManifestState::Waiting {
            start_url: start_url.clone(),
            expires_at_ms: 9_999_999_999_000,
        };
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = visible_texts(&rt);
        assert!(rt.find("setup-manifest-waiting").is_some());
        assert!(texts.iter().any(|t| t == "Waiting for GitHub"));
        assert!(texts.iter().any(|t| {
            t == "Finish creating the GitHub App in your browser. This screen checks automatically every 2 seconds."
        }));
        assert_setup_invariants(&rt, "Manifest Waiting");

        click(&mut rt, "setup-manifest-open-again-btn");
        assert_eq!(rt.take_url_requests(), vec![start_url]);

        click(&mut rt, "setup-manifest-cancel-btn");
        let cmd = rx.try_recv().expect("CancelSetupManifest command");
        assert!(matches!(cmd, AppCommand::CancelSetupManifest));
    }

    #[test]
    fn manifest_failed_and_expired_render_notices_and_restart() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(no_app_setup());
            s.setup_manifest = SetupManifestState::Failed {
                message: "Manifest state expired on GitHub.".to_owned(),
            };
        });

        assert!(rt.find("setup-manifest-error").is_some());
        let tree = rt.accessibility_json();
        let err_node = find_a11y(&tree, "setup-manifest-error").expect("error alert node");
        assert_eq!(err_node.get("role").and_then(Value::as_str), Some("alert"));
        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "Manifest state expired on GitHub."));
        assert!(rt.find("setup-app-name-input").is_some());
        assert_setup_invariants(&rt, "Manifest Failed");

        rt.state.setup_manifest = SetupManifestState::Expired {
            message: "The GitHub App creation request expired after 10 minutes.".to_owned(),
        };
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("setup-manifest-expired").is_some());
        let texts = visible_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "The GitHub App creation request expired after 10 minutes.")
        );
        assert_setup_invariants(&rt, "Manifest Expired");

        click(&mut rt, "setup-manifest-restart-btn");
        assert_eq!(rt.state.setup_manifest, SetupManifestState::Idle);
        let cmd = rx.try_recv().expect("CancelSetupManifest on restart");
        assert!(matches!(cmd, AppCommand::CancelSetupManifest));
    }

    #[test]
    fn setup_identity_refusal_renders_per_repository_details() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(no_app_setup());
            s.setup_identity_refusal = Some(vec![
                SetupIdentityRefusedRepo {
                    repository: "acme/core".to_owned(),
                    message: "Missing push permission".to_owned(),
                },
                SetupIdentityRefusedRepo {
                    repository: "acme/web".to_owned(),
                    message: "Repository not found".to_owned(),
                },
            ]);
        });

        assert!(rt.find("setup-identity-refusal").is_some());
        let tree = rt.accessibility_json();
        let refusal_node = find_a11y(&tree, "setup-identity-refusal").expect("refusal alert node");
        assert_eq!(refusal_node.get("role").and_then(Value::as_str), Some("alert"));
        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "acme/core: Missing push permission"));
        assert!(texts.iter().any(|t| t == "acme/web: Repository not found"));
        assert_setup_invariants(&rt, "Identity Refusal");

        click(&mut rt, "setup-use-personal-btn");
        let cmd = rx.try_recv().expect("SaveSetupIdentity command");
        assert!(matches!(
            cmd,
            AppCommand::SaveSetupIdentity { ref identity } if identity == "personal"
        ));
    }

    #[test]
    fn needs_installation_renders_notices_actions_and_return_guidance() {
        let install_url = "https://github.com/apps/usine/installations/new".to_owned();
        let (mut rt, _rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView {
                raw: json!({
                    "_tag": "NeedsInstallation",
                    "problems": [{
                        "problem": { "_tag": "AppNotInstalled" },
                        "notice": {
                            "code": "github.app_not_installed",
                            "severity": "error",
                            "title": "App not installed",
                            "message": "Install the App on acme.",
                            "actions": [{
                                "_tag": "Open",
                                "label": "Install App on GitHub",
                                "url": install_url
                            }]
                        }
                    }]
                }),
            });
        });

        assert!(rt.find("setup-needs-installation").is_some());
        assert!(rt.find("setup-install-return-hint").is_some());
        let texts = visible_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "After you install the App on GitHub, return to this window.")
        );
        assert!(
            texts
                .iter()
                .any(|t| t == "Checking installation status automatically…")
        );
        assert!(texts.iter().any(|t| t.contains("Install the App on acme.")));
        assert_setup_invariants(&rt, "NeedsInstallation");

        click(&mut rt, "setup-problem-action-0");
        assert_eq!(rt.take_url_requests(), vec![install_url]);
    }

    #[test]
    fn repositories_sign_in_enrolls_first_member_across_browser_auth_states() {
        let auth_url = "https://127.0.0.1:4190/auth/app/req-42".to_owned();
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView {
                raw: json!({
                    "_tag": "Repositories",
                    "signIn": true,
                    "github": true,
                    "problems": []
                }),
            });
        });

        assert!(rt.find("setup-first-member-card").is_some());
        assert_setup_invariants(&rt, "Repositories SignIn Idle");
        click(&mut rt, "setup-member-signin-btn");
        let cmd = rx.try_recv().expect("StartSetupMemberSignIn command");
        assert!(matches!(cmd, AppCommand::StartSetupMemberSignIn));

        // Non-enrolling Waiting falls back to Sign in with GitHub button.
        rt.state.browser_auth = BrowserAuthState::Waiting {
            connection_id: "remote-1".to_owned(),
            origin: "https://remote.example".to_owned(),
            request_id: "req-remote".to_owned(),
            authorize_url: "https://remote.example/auth/app/req-remote".to_owned(),
            enrolling_first_member: false,
            expires_at_ms: 9_999_999_999_000,
        };
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("setup-member-signin-btn").is_some());
        assert!(rt.find("setup-member-signin-open-again-btn").is_none());

        // Waiting with enrolling_first_member: true shows Open again & Cancel.
        rt.state.browser_auth = BrowserAuthState::Waiting {
            connection_id: "local".to_owned(),
            origin: "http://127.0.0.1:4190".to_owned(),
            request_id: "req-42".to_owned(),
            authorize_url: auth_url.clone(),
            enrolling_first_member: true,
            expires_at_ms: 9_999_999_999_000,
        };
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "Waiting for the browser"));
        assert_setup_invariants(&rt, "Repositories SignIn Waiting");

        click(&mut rt, "setup-member-signin-open-again-btn");
        assert_eq!(rt.take_url_requests(), vec![auth_url]);

        click(&mut rt, "setup-member-signin-cancel-btn");
        let cancel_cmd = rx.try_recv().expect("CancelBrowserSignIn command");
        assert!(matches!(cancel_cmd, AppCommand::CancelBrowserSignIn));

        // Starting / Exchanging shows status + Cancel.
        rt.state.browser_auth = BrowserAuthState::Exchanging {
            connection_id: "local".to_owned(),
            origin: "http://127.0.0.1:4190".to_owned(),
        };
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "Signing in with GitHub…"));
        assert!(rt.find("setup-member-signin-cancel-btn").is_some());

        // Failed shows danger Callout + retry Sign in with GitHub button.
        rt.state.browser_auth = BrowserAuthState::Failed {
            connection_id: "local".to_owned(),
            origin: "http://127.0.0.1:4190".to_owned(),
            message: "Sign-in was denied in the browser.".to_owned(),
        };
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("setup-member-signin-error").is_some());
        let texts = visible_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "Sign-in was denied in the browser.")
        );
        assert_setup_invariants(&rt, "Repositories SignIn Failed");
        click(&mut rt, "setup-member-signin-btn");
        let retry_cmd = rx.try_recv().expect("retry StartSetupMemberSignIn command");
        assert!(matches!(retry_cmd, AppCommand::StartSetupMemberSignIn));
    }
}
