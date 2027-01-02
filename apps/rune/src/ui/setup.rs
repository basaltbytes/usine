//! Essential onboarding screen: GitHub App creation, personal identity, installation guidance,
//! first-member enrolment, factory activation, and dynamic provider connection cards rendered
//! from `ProviderStatusView` (zero hardcoded provider names).

mod access;
mod organization;
mod providers;
mod recovery;

use rune::{El, Icon, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::SetupStateView;
use usine_rune_core::commands::{AppCommand, BrowserAuthState, SetupManifestState};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{
    Callout, field_block, loading_skeleton_panel, nested_standard_card, open_external_url,
    page_heading, page_scroll, standard_card, status_badge, surface_card,
};
use crate::ui::settings::instance;

use providers::providers_section;

const MAX_GITHUB_APP_NAME_CHARS: usize = 34;

pub fn view(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    instance::mount_supervisor_models(state, instance::SupervisorPage::Setup, overlays);
    let setup = state.setup.as_ref();
    let can_activate = setup.is_some_and(SetupStateView::can_activate);
    let subtitle = text(
        "Connect a GitHub identity and model credentials so loops can run on your repositories.",
    )
    .font(theme.kit.ty.ui)
    .color(theme.colors.text_muted)
    .wrap()
    .w_full();
    let activate_btn = Button::new("Activate factory")
        .icon(&icons::PLAY)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .disabled(!can_activate || state.entity_editor.dirty || state.entity_editor.saving)
        .on_press(|s: &mut AppState| s.send(AppCommand::ActivateSetup))
        .build(&theme.kit)
        .shrink_by(0.0)
        .key("setup-activate-btn");
    let header = page_heading(
        text("Factory setup"),
        None,
        Some(subtitle),
        Some(activate_btn),
        theme,
    );

    let providers = match &state.providers {
        Some(p) => providers_section(state, p, theme),
        None => loading_skeleton_panel("Loading provider connections…", 4, theme),
    };
    let content = col()
        .key("setup-content")
        .child(header)
        .child(github_identity_section(state, setup, theme))
        .children(can_activate.then(|| recovery::supervisor(state, theme)))
        .child(providers);
    page_scroll(state, "setup-scroll", content, theme)
}

fn spread_row() -> El {
    row().w_full().center_y().justify_between()
}

fn action_row() -> El {
    row().gap(8.0).center_y().flex_wrap()
}

fn title_text(label: impl Into<String>, theme: &UsineTheme) -> El {
    text(label.into())
        .font(theme.kit.ty.ui_medium)
        .color(theme.colors.text)
}

fn muted_small(msg: impl Into<String>, theme: &UsineTheme) -> El {
    text(msg.into())
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .wrap()
        .w_full()
}

fn callout_box(
    callout: Callout,
    title: &str,
    desc: impl Into<String>,
    key: impl Into<String>,
    theme: &UsineTheme,
) -> El {
    callout
        .title(title)
        .description(desc)
        .build(&theme.kit)
        .key(key.into())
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
        .on_press(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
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
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(col().grow(1.0).shrink().min_w(0.0).child(input))
        .child(btn)
}

fn github_identity_section(
    state: &AppState,
    setup: Option<&SetupStateView>,
    theme: &UsineTheme,
) -> El {
    let badge = setup
        .filter(|s| s.can_activate())
        .map(|_| status_badge("live", Some("Configured"), theme));
    let heading = row()
        .gap(8.0)
        .center_y()
        .child(
            icon(&icons::SHIELD, 16.0)
                .color(theme.colors.accent)
                .a11y_hidden(),
        )
        .child(
            text("GitHub identity")
                .font(theme.heading_lg())
                .color(theme.colors.text),
        );
    let mut card = standard_card(theme).key("setup-github-card").child(
        spread_row()
            .gap(8.0)
            .flex_wrap()
            .child(heading)
            .children(badge),
    );

    if let crate::state::SetupRead::Failed(message) = &state.setup_read {
        card = card.child(callout_box(
            Callout::danger().role("alert"),
            "Could not check GitHub access",
            message,
            "setup-read-error",
            theme,
        ));
        if setup.is_none() {
            return card.child(access::check_button(state, "Check again", theme));
        }
    }

    let Some(setup_view) = setup else {
        return card.child(
            text("Checking local GitHub credentials…")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted),
        );
    };

    match setup_view.tag() {
        "NoApp" => {
            if setup_view.replaced() {
                card = card.child(muted_small(
                    "Previous GitHub App credentials were set aside. Create a new App or switch to your personal GitHub account.",
                    theme,
                ));
            }
            card = card
                .child(create_app_card(state, setup_view, theme))
                .child(recovery::restore(state, theme));
            append_personal_identity(card, state, setup_view, theme)
        }
        "PersonalReady" | "PersonalUnavailable" => {
            append_personal_identity(card, state, setup_view, theme).child(app_instead_btn(theme))
        }
        "MissingKey" => {
            let msg = setup_view
                .raw
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("GitHub App credentials are missing or cannot be loaded.");
            card.child(callout_box(
                Callout::danger().role("alert"),
                "GitHub App credentials missing",
                msg,
                "setup-missing-key",
                theme,
            ))
            .child(recovery::restore(state, theme))
            .child(create_app_card(state, setup_view, theme))
        }
        "Ready" => {
            card = card.child(
                muted_small(
                    "Click Activate factory above to start running loops.",
                    theme,
                )
                .key("setup-identity-ready"),
            );
            access::append(card, state, setup_view, theme)
        }
        _ => access::append(card, state, setup_view, theme),
    }
}

fn submit_setup_manifest(state: &mut AppState) {
    let raw_name = state.setup_app_name.text.trim();
    if raw_name.chars().count() > MAX_GITHUB_APP_NAME_CHARS {
        return;
    }
    let name = if raw_name.is_empty() {
        "usine"
    } else {
        raw_name
    }
    .to_owned();
    let raw_org = state.setup_app_org.text.trim();
    let organization = (!raw_org.is_empty()).then(|| raw_org.to_owned());
    state.send(AppCommand::StartSetupManifest { name, organization });
}

fn create_app_card(state: &AppState, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    let mut card = nested_standard_card(theme)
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
            let too_long =
                state.setup_app_name.text.trim().chars().count() > MAX_GITHUB_APP_NAME_CHARS;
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
            let guidance = organization::guidance(&setup_view.owners(), &setup_view.repositories());
            let org_input = TextInput::new(&state.setup_app_org)
                .label("GitHub organization")
                .placeholder("Optional GitHub organization")
                .width(None)
                .on_edit(|s: &mut AppState| &mut s.setup_app_org)
                .on_submit(|s: &mut AppState, _| submit_setup_manifest(s))
                .build(&theme.kit)
                .key("setup-app-org-input");
            let create_btn = primary_btn(
                "Create GitHub App",
                &icons::EXTERNAL,
                "setup-create-app-btn",
                too_long,
                submit_setup_manifest,
                theme,
            );
            card.child(field_block(
                "GitHub App name",
                None,
                too_long.then_some("App name must be 34 characters or fewer."),
                name_input,
                theme,
            ))
            .child(field_block(
                "GitHub organization",
                Some(&guidance.hint),
                None,
                org_input,
                theme,
            ))
            .children(guidance.link.map(|url| {
                row().child(open_url_btn(
                    "Change the registry",
                    url.into(),
                    "setup-change-registry",
                    theme,
                ))
            }))
            .children(
                guidance
                    .warning
                    .map(|message| Callout::warning().description(message).build(&theme.kit)),
            )
            .child(row().child(create_btn))
        }
        SetupManifestState::Submitting => card
            .child(
                text("Preparing GitHub App manifest…")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted)
                    .wrap()
                    .w_full(),
            )
            .child(row().child(primary_btn(
                "Create GitHub App",
                &icons::EXTERNAL,
                "setup-create-app-btn",
                true,
                |_| {},
                theme,
            ))),
        SetupManifestState::Waiting { start_url, .. } => card.child(
            surface_card(col(), theme)
                .key("setup-manifest-waiting")
                .w_full()
                .padding(12.0)
                .gap(8.0)
                .border(1.0, tone_border(theme.colors.accent))
                .child(title_text("Waiting for GitHub", theme))
                .child(muted_small(
                    "Finish creating the GitHub App in your browser. Waiting for callback…",
                    theme,
                ))
                .child(
                    action_row()
                        .child(open_url_btn(
                            "Open again",
                            start_url.clone(),
                            "setup-manifest-open-again-btn",
                            theme,
                        ))
                        .child(cancel_btn(
                            AppCommand::CancelSetupManifest,
                            "setup-manifest-cancel-btn",
                            theme,
                        )),
                ),
        ),
        SetupManifestState::Expired { message } => card
            .child(callout_box(
                Callout::warning(),
                "GitHub App creation expired",
                message.clone(),
                "setup-manifest-expired",
                theme,
            ))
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

fn append_personal_identity(
    mut card: El,
    state: &AppState,
    setup_view: &SetupStateView,
    theme: &UsineTheme,
) -> El {
    if let Some(login) = setup_view.personal_login() {
        let source = setup_view.personal_source().unwrap_or("local credential");
        if setup_view.personal_workflows_withheld() {
            let warning = if source == "gh" {
                "The token from gh lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows. To add it, run gh auth refresh --scopes workflow."
            } else {
                "USINE_GITHUB_TOKEN lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows."
            };
            card = card.child(
                Callout::warning()
                    .role("status")
                    .description(warning)
                    .build(&theme.kit)
                    .key("setup-workflows-withheld"),
            );
        }
        let summary = col()
            .gap(2.0)
            .child(title_text(
                format!("Personal GitHub account @{login}"),
                theme,
            ))
            .child(
                text(format!("Detected from {source}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            );
        let use_btn = primary_btn(
            "Use personal GitHub account",
            &icons::CHECK,
            "setup-use-personal-btn",
            !setup_view.can_use_personal(),
            |s: &mut AppState| {
                s.send(AppCommand::SaveSetupIdentity {
                    identity: "personal".to_owned(),
                })
            },
            theme,
        );
        card = card.child(
            nested_standard_card(theme)
                .key("setup-personal-detected")
                .child(
                    spread_row()
                        .gap(12.0)
                        .flex_wrap()
                        .child(summary)
                        .child(use_btn),
                ),
        );
    } else if let Some(msg) = setup_view.personal_unavailable_message() {
        card = card
            .child(callout_box(
                Callout::warning(),
                "Personal GitHub account unavailable",
                msg,
                "setup-personal-unavailable",
                theme,
            ))
            .child(access::check_button(state, "Check again", theme));
    } else if let Some(personal) = setup_view.personal()
        && personal.get("_tag").and_then(Value::as_str) == Some("PersonalNotLocal")
    {
        let detail = match (
            personal.get("worker").and_then(Value::as_str),
            personal.get("kind").and_then(Value::as_str),
        ) {
            (Some(w), Some(k)) => format!(
                "Personal GitHub identity requires all workers to be local. Worker {w} is {k}."
            ),
            _ => "Personal GitHub identity requires all workers to be local.".to_owned(),
        };
        card = card.child(callout_box(
            Callout::neutral(),
            "Personal GitHub account unavailable",
            detail,
            "setup-personal-not-local",
            theme,
        ));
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

/// Leaves the personal login that the configuration sets. Setup then offers a new App.
fn app_instead_btn(theme: &UsineTheme) -> El {
    row().child(
        Button::new("Create a GitHub App instead")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                s.send(AppCommand::SaveSetupIdentity {
                    identity: "app".to_owned(),
                });
            })
            .build(&theme.kit)
            .key("setup-app-instead-btn"),
    )
}

fn first_member_card(state: &AppState, setup_view: &SetupStateView, theme: &UsineTheme) -> El {
    let mut card = nested_standard_card(theme)
        .key("setup-first-member-card")
        .child(title_text("Enroll first member", theme))
        .child(muted_small(
            "Sign in with GitHub through this App to become the instance's first admin.",
            theme,
        ));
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
        BrowserAuthState::Waiting {
            authorize_url,
            enrolling_first_member: true,
            ..
        } => card
            .child(title_text("Waiting for the browser", theme))
            .child(
                action_row()
                    .child(open_url_btn(
                        "Open again",
                        authorize_url.clone(),
                        "setup-member-signin-open-again-btn",
                        theme,
                    ))
                    .child(cancel_btn(
                        AppCommand::CancelBrowserSignIn,
                        "setup-member-signin-cancel-btn",
                        theme,
                    )),
            ),
        BrowserAuthState::Starting { .. } | BrowserAuthState::Exchanging { .. } => card
            .child(
                text("Signing in with GitHub…")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted),
            )
            .child(row().child(cancel_btn(
                AppCommand::CancelBrowserSignIn,
                "setup-member-signin-cancel-btn",
                theme,
            ))),
        BrowserAuthState::Failed { message, .. } => card
            .child(callout_box(
                Callout::danger().role("alert"),
                "Sign-in failed",
                message.clone(),
                "setup-member-signin-error",
                theme,
            ))
            .child(start_signin()),
        _ => card.child(start_signin()),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::rune_json::Value;
    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{SetupIdentityRefusedRepo, SetupStateView};
    use usine_rune_core::commands::{
        AppCommand, BackendEvent, BrowserAuthState, SetupManifestState,
    };

    use super::view;
    use crate::state::AppState;
    use crate::ui::tests_layout::assert_label_above;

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
        let mut overlays = Vec::new();
        let page = col()
            .w_full()
            .h_full()
            .fill(state.theme.colors.canvas)
            .child(view(state, &state.theme, &mut overlays));
        rune_kit::root(page, overlays)
    }

    fn build_setup_runtime(
        configure: impl FnOnce(&mut AppState),
    ) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-setup-test"), Some(tx));
        state.mark_scene_fixture();
        configure(&mut state);

        let mut rt = Runtime::new(
            state,
            setup_harness_view,
            (1200.0, 960.0),
            Env::new(true, 1.0),
        );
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
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "{context}: PaintKeep mismatches"
        );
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
    fn supervisor_status_explains_why_the_configured_model_is_not_ready() {
        use crate::ui::tests_layout::mount_scene;
        let (mut rt, _) = mount_scene("setup-supervisor-ready", (960.0, 620.0), |_| {});
        assert!(visible_texts(&rt).iter().any(|t| t == "Ready"));
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConversationStatusLoaded(
                    serde_json::from_value(json!({
                        "state": "setup-required", "reason": "Model unavailable."
                    }))
                    .unwrap(),
                ),
                tx,
            );
        });
        rt.frame(1.0 / 60.0);
        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "Not ready"));
        assert!(texts.iter().any(|t| t == "Model unavailable."));
    }

    #[test]
    fn supervisor_before_activation_hides_the_setup_server_conversation_error() {
        use crate::ui::tests_layout::mount_scene;
        let reason = "Conversations are unavailable until GitHub App setup is complete.";
        let (rt, _) = mount_scene("setup-supervisor-not-ready", (960.0, 620.0), |s| {
            s.conversation_status.as_mut().unwrap().reason = Some(reason.into());
            s.on_setup_loaded(
                SetupStateView {
                    raw: json!({"_tag": "Ready"}),
                },
                None,
                Some(false),
            );
        });
        let texts = visible_texts(&rt);
        assert!(texts.iter().any(|t| t == "Checked when usine opens"));
        assert!(!texts.iter().any(|t| t == "Not ready" || t == reason));
    }

    #[test]
    fn supervisor_setup_saves_the_chosen_brain_without_changing_other_settings() {
        use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationEntityView};
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView {
                raw: json!({"_tag":"Ready"}),
            });
            s.capabilities.supervisor_harnesses = vec!["local".into(), "remote".into()];
            s.model_catalog_pending = false;
            s.model_catalog = serde_json::from_value(json!({ "remote": {
                "options": [{ "id": "effort", "label": "Effort", "kind": "select", "choices": [
                    { "id": "medium", "label": "Medium" }, { "id": "high", "label": "High" },
                ] }],
                "models": [],
            } }))
            .expect("a catalog");
            let ed = &mut s.entity_editor;
            ed.open_for("settings", "instance", true);
            ed.loading = false;
            ed.form_value = json!({"settings":{"ci_poll_interval":90}});
            ed.entity = Some(ConfigurationEntityView {
                key: ConfigurationEntityKey::new("settings", "instance"),
                number: 9,
                value: ed.form_value.clone(),
                text: String::new(),
                quarantine: None,
                can: None,
            });
        });
        click(&mut rt, "instance-supervisor-enabled");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt.click("instance-supervisor-harness/segment1");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.entity_editor.form_value["settings"]["supervisor"]["harness"],
            "remote"
        );
        click(&mut rt, "instance-supervisor-effort-item-high");
        assert_eq!(
            rt.state.entity_editor.form_value["settings"]["supervisor"]["effort"],
            "high"
        );
        click(&mut rt, "instance-field-settings.supervisor.effort");
        rt.key(crate::ui::tests::shortcut('a'));
        rt.paste("persistent");
        crate::ui::tests::enter_value(&mut rt, "instance-supervisor-model", "  model-a  ");
        click(&mut rt, "setup-activate-btn");
        assert!(
            rx.try_recv().is_err(),
            "unsaved supervisor settings must block activation"
        );
        click(&mut rt, "entity-save-settings-instance");
        let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
            panic!("expected supervisor settings save");
        };
        assert_eq!(replacement.expected, 9);
        assert_eq!(
            replacement.value.unwrap(),
            json!({"version": 2, "settings":{
                "web_pages":"all", "upgrade_channel":"latest", "upgrade_mode":"propose",
                "ci_poll_interval":90,
                "supervisor":{"harness":"remote","model":"model-a","effort":"persistent"}
            }})
        );
    }

    #[test]
    fn missing_key_restores_file_contents_and_clears_the_secret() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView {
                raw: json!({"_tag":"MissingKey"}),
            });
            s.setup_credentials = TextEdit::new("saved credentials");
        });
        click(&mut rt, "setup-restore");
        assert!(
            matches!(rx.try_recv().unwrap(), AppCommand::RestoreSetup { credentials }
            if credentials == "saved credentials")
        );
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
                    setup: SetupStateView {
                        raw: json!({"_tag": "Ready"}),
                    },
                    providers: None,
                    runtime_running: Some(false),
                },
                tx,
            );
        });
        assert!(rt.state.setup_credentials.text.is_empty());
    }

    #[test]
    fn rejected_app_requires_confirmation_before_replacement() {
        let setup = SetupStateView {
            raw: json!({"_tag":"NeedsInstallation",
                "problems":[{"_tag":"AppCredentialsRejected"}]}),
        };
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.on_setup_loaded(setup.clone(), None, Some(true));
        });
        assert!(rt.find("setup-replace").is_none());
        rt.update(|s, _| s.on_setup_loaded(setup, None, Some(false)));
        rt.frame(1.0 / 60.0);
        click(&mut rt, "setup-replace");
        assert!(rx.try_recv().is_err());
        click(&mut rt, "setup-confirm-replace");
        assert!(matches!(
            rx.try_recv().unwrap(),
            AppCommand::ReplaceSetupApp
        ));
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
    fn setup_refresh_preserves_a_cleared_organization_until_the_suggestion_changes() {
        let (mut rt, mut rx) = build_setup_runtime(|_| {});
        let load = |rt: &mut Runtime<AppState>, setup| {
            rt.update(|s, tx| {
                s.apply_backend_event(
                    BackendEvent::SetupLoaded {
                        setup,
                        providers: None,
                        runtime_running: Some(false),
                    },
                    tx,
                );
            });
            rt.frame(1.0 / 60.0);
        };
        load(&mut rt, no_app_setup());
        click(&mut rt, "setup-create-app-btn");
        assert!(
            matches!(rx.try_recv().unwrap(), AppCommand::StartSetupManifest {
            organization: Some(org), ..
        } if org == "acme")
        );

        rt.state.setup_app_org = TextEdit::default();
        load(&mut rt, no_app_setup());
        click(&mut rt, "setup-create-app-btn");
        assert!(matches!(
            rx.try_recv().unwrap(),
            AppCommand::StartSetupManifest {
                organization: None,
                ..
            }
        ));

        let mut next = no_app_setup();
        next.raw["owners"][0]["login"] = json!("other");
        load(&mut rt, next);
        assert_eq!(rt.state.setup_app_org.text, "other");
    }

    #[test]
    fn no_app_form_submits_trimmed_manifest_and_defaults_empty_name() {
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(no_app_setup());
            s.setup_app_name = TextEdit::new("  acme-bot  ");
            s.setup_app_org = TextEdit::new("  acme-org  ");
        });

        assert!(rt.find("setup-create-app-card").is_some());
        assert_label_above(&rt, "setup-app-name-input", "GitHub App name");
        assert_label_above(&rt, "setup-app-org-input", "GitHub organization");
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
            t == "Finish creating the GitHub App in your browser. Waiting for callback…"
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
        assert!(
            texts
                .iter()
                .any(|t| t == "Manifest state expired on GitHub.")
        );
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
    fn withheld_workflow_scope_explains_the_fix_for_the_detected_token() {
        let (gh, _) = build_setup_runtime(|s| {
            let mut setup = no_app_setup();
            setup.raw["personal"]["workflows"] = json!("withheld");
            s.setup = Some(setup);
        });
        assert!(
            visible_texts(&gh)
                .iter()
                .any(|t| t.contains("gh auth refresh --scopes workflow"))
        );
        let (env, _) = build_setup_runtime(|s| {
            s.setup = Some(SetupStateView {
                raw: json!({"_tag":"PersonalReady","login":"alice","source":"environment","workflows":"withheld"}),
            });
        });
        assert!(visible_texts(&env).iter().any(|t| t == "USINE_GITHUB_TOKEN lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows."));
        assert!(env.find("setup-use-personal-btn").is_some());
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
        assert_eq!(
            refusal_node.get("role").and_then(Value::as_str),
            Some("alert")
        );
        let texts = visible_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "acme/core: Missing push permission")
        );
        assert!(texts.iter().any(|t| t == "acme/web: Repository not found"));
        assert_setup_invariants(&rt, "Identity Refusal");

        click(&mut rt, "setup-use-personal-btn");
        let cmd = rx.try_recv().expect("SaveSetupIdentity command");
        assert!(matches!(
            cmd,
            AppCommand::SaveSetupIdentity { ref identity } if identity == "personal"
        ));
    }

    /// Catches a personal login that setup can't leave when its token doesn't work, and a second
    /// way to an App beside the form that creates one.
    #[test]
    fn the_personal_login_of_the_configuration_can_give_way_to_a_github_app() {
        for raw in [
            json!({"_tag":"PersonalReady","login":"alice","source":"gh"}),
            json!({"_tag":"PersonalUnavailable","message":"GitHub refused the token."}),
        ] {
            let (mut rt, mut rx) = build_setup_runtime(|s| s.setup = Some(SetupStateView { raw }));
            let texts = visible_texts(&rt);
            assert!(texts.iter().any(|t| t == "Create a GitHub App instead"));
            assert_setup_invariants(&rt, "Personal login");
            click(&mut rt, "setup-app-instead-btn");
            assert!(matches!(
                rx.try_recv().expect("SaveSetupIdentity command"),
                AppCommand::SaveSetupIdentity { ref identity } if identity == "app"
            ));
        }
        let (rt, _rx) = build_setup_runtime(|s| s.setup = Some(no_app_setup()));
        assert!(rt.find("setup-app-instead-btn").is_none());
    }

    #[test]
    fn installation_check_blocks_repeated_clicks_until_success_failure_or_server_stop() {
        use usine_rune_core::commands::ServerPhase;
        let setup = SetupStateView {
            raw: json!({"_tag":"NeedsInstallation", "problems":[]}),
        };
        let (mut rt, mut rx) = build_setup_runtime(|s| {
            s.setup = Some(setup.clone());
            s.server.phase = ServerPhase::Ready;
        });
        let shows_the_busy_mark = |rt: &Runtime<AppState>| {
            let elements = rt.elements();
            let mut button = elements.iter().filter(|e| e.path.contains("setup-check"));
            button.any(|e| {
                e.key.as_deref() == Some("usine-tile-0") && e.visible[2] > 0.0 && !e.exiting
            })
        };
        let mut stopped = rt.state.server.clone();
        stopped.phase = ServerPhase::Idle;
        for result in [
            BackendEvent::SetupLoadFailed("GitHub is offline".into()),
            BackendEvent::SetupLoaded {
                setup,
                providers: None,
                runtime_running: Some(false),
            },
            BackendEvent::ServerStatusChanged(stopped),
        ] {
            assert!(visible_texts(&rt).iter().any(|t| t == "Check installation"));
            click(&mut rt, "setup-check");
            assert!(matches!(rx.try_recv().unwrap(), AppCommand::CheckSetup));
            assert!(shows_the_busy_mark(&rt));
            click(&mut rt, "setup-check");
            assert!(rx.try_recv().is_err());
            rt.update(|s, tx| s.apply_backend_event(result, tx));
            rt.frame(1.0 / 60.0);
            assert!(!shows_the_busy_mark(&rt));
        }
        click(&mut rt, "setup-check");
        assert!(matches!(rx.try_recv().unwrap(), AppCommand::CheckSetup));
    }

    #[test]
    fn unavailable_personal_login_can_be_checked_again_with_or_without_an_app_choice() {
        let unavailable = json!({"_tag":"PersonalUnavailable", "message":"Sign in to GitHub."});
        for raw in [
            json!({"_tag":"NoApp", "personal": unavailable}),
            unavailable,
        ] {
            let (mut rt, mut rx) = build_setup_runtime(|s| s.setup = Some(SetupStateView { raw }));
            assert!(visible_texts(&rt).iter().any(|t| t == "Check again"));
            click(&mut rt, "setup-check");
            assert!(matches!(rx.try_recv().unwrap(), AppCommand::CheckSetup));
        }
    }

    #[test]
    fn access_warnings_keep_each_repair_link_in_its_own_row() {
        for tag in ["Ready", "Repositories"] {
            let (mut rt, _) = build_setup_runtime(|s| {
                s.setup = Some(SetupStateView {
                    raw: json!({"_tag":tag, "problems": [
                        {"problem": {"_tag":"AppCredentialsRejected"}, "notice": {
                            "title":"Credentials rejected", "message":"Check your private key."
                        }},
                        {"notice":{"title":"Repository unavailable", "message":"Check acme/web.",
                            "actions":[{"_tag":"Open","label":"Open repository","url":"https://github.com/acme/web"}]}}
                    ]}),
                });
            });
            assert!(rt.find("setup-check").is_some());
            assert!(rt.find("setup-replace").is_none());
            let elements = rt.elements();
            let second = elements
                .iter()
                .find(|e| e.key.as_deref() == Some("setup-problem-1"))
                .unwrap();
            assert!(elements.iter().any(|e| e.path.starts_with(&second.path)
                && e.text.as_deref() == Some("Check acme/web.")));
            assert!(elements.iter().any(|e| e.path.starts_with(&second.path)
                && e.key.as_deref() == Some("setup-problem-1-action-0")));
            click(&mut rt, "setup-problem-1-action-0");
            assert_eq!(rt.take_url_requests(), ["https://github.com/acme/web"]);
        }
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

        assert!(rt.find("setup-problem-0").is_some());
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

        click(&mut rt, "setup-problem-0-action-0");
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
