//! Instance Members administration view (`Route::Members`): GitHub identity notice,
//! member enrollment, member role binding chips, and two-step member removal.

use chrono::{Local, TimeZone, Utc};
use rune::{Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::api::types::{
    GitHubIdentityView, MemberView, PermissionScope, RoleBindingView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{empty_state, inset_header_corners, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::palette::page::{self, PageButton};
use crate::ui::settings::editor::{
    PageKind, field_block, settings_card, settings_page, settings_page_header, status_pill,
    two_step_danger_button,
};

fn format_member_date(epoch_ms: i64, deterministic: bool) -> String {
    let Some(utc) = Utc.timestamp_millis_opt(epoch_ms).single() else {
        return "—".to_owned();
    };
    if deterministic {
        utc.format("%Y-%m-%d").to_string()
    } else {
        utc.with_timezone(&Local).format("%Y-%m-%d").to_string()
    }
}

fn dispatch_add_member(state: &mut AppState) {
    let login = state.members_ui.add_login.text.trim().to_owned();
    if login.is_empty() || state.members_ui.adding {
        return;
    }
    if login.chars().count() > 39 {
        state.members_ui.add_error =
            Some("GitHub logins are at most 39 characters long.".to_owned());
        return;
    }
    state.members_ui.adding = true;
    state.members_ui.add_error = None;
    state.send(AppCommand::AddMember { login });
}

/// Renders `Route::Members`.
pub fn view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    let ui = &state.members_ui;

    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .disabled(ui.loading)
        .on_press(|s: &mut AppState| {
            s.members_ui.loading = true;
            s.members_ui.error = None;
            s.send(AppCommand::LoadMembers);
            s.send(AppCommand::LoadGitHubIdentity);
            s.send(AppCommand::LoadConfiguration);
        })
        .build(&theme.kit)
        .key("members-refresh");

    let body = col()
        .key("members-content")
        .w_full()
        .gap(20.0)
        .child(settings_page_header(
            state,
            "Members",
            Some("Role bindings control access to the instance and projects."),
            Some(refresh_btn),
            theme,
        ))
        .child(add_member_card(state, theme))
        .child(members_table_card(state, theme));

    settings_page("members-scroll", PageKind::List, body, theme)
}

fn add_member_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.members_ui;

    if let Some(GitHubIdentityView::Personal { ref login, .. }) = ui.github_identity {
        return col()
            .key("members-personal-identity-card")
            .w_full()
            .padding(16.0)
            .gap(8.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, tone_border(theme.colors.warning))
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(icon(&icons::INFO, 15.0).color(theme.colors.warning))
                    .child(
                        text("Personal GitHub identity")
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text),
                    )
                    .child(status_pill("Single member", theme.colors.warning, theme)),
            )
            .child(
                text(format!(
                    "This instance acts on GitHub as @{login}, so only @{login} can sign in. Switch to a GitHub App to add additional members."
                ))
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext1)
                .wrap(),
            );
    }

    let trimmed = ui.add_login.text.trim();
    let permitted = page::permitted(
        "Add member",
        state.session_can.as_ref().map(|can| &can.add_member),
    );
    let can_submit =
        permitted && !ui.adding && !trimmed.is_empty() && trimmed.chars().count() <= 39;

    let input = TextInput::new(&ui.add_login)
        .placeholder("GitHub login (e.g. octocat)")
        .width(None)
        .invalid(ui.add_error.is_some())
        .read_only(ui.adding)
        .on_edit(|s: &mut AppState| &mut s.members_ui.add_login)
        .on_change(|s: &mut AppState, _| {
            s.members_ui.add_error = None;
        })
        .on_submit(move |s: &mut AppState, _| {
            if permitted {
                dispatch_add_member(s);
            }
        })
        .build(&theme.kit)
        .key("members-add-login-input");

    let submit_btn = Button::new(if ui.adding { "Adding…" } else { "Add member" })
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .page_action("Add member", can_submit, dispatch_add_member)
        .build(&theme.kit)
        .key("members-add-submit");

    let mut form_body = col().key("members-add-form").w_full().gap(12.0).child(
        row()
            .w_full()
            .gap(10.0)
            .items_end()
            .flex_wrap()
            .child(col().grow(1.0).shrink().min_w(220.0).child(field_block(
                "GitHub login",
                None,
                None,
                input,
                theme,
            )))
            .child(row().shrink_by(0.0).child(submit_btn)),
    );

    if let Some(err) = &ui.add_error {
        form_body = form_body.child(
            Callout::danger()
                .role("alert")
                .title("Could not add member")
                .description(err.clone())
                .build(&theme.kit)
                .key("members-add-error"),
        );
    }

    settings_card(
        "Add member",
        Some("Enroll a GitHub user so they can sign in."),
        None,
        form_body,
        theme,
    )
}

fn binding_chip(binding: &RoleBindingView, theme: &UsineTheme) -> El {
    let (scope_text, target_route) = match &binding.scope {
        PermissionScope::Instance => (
            "Instance".to_owned(),
            Route::InstanceBinding {
                binding: binding.name.clone(),
            },
        ),
        PermissionScope::Project { project } => (
            project.clone(),
            Route::ProjectBinding {
                project: project.clone(),
                binding: binding.name.clone(),
            },
        ),
    };
    let tone = match binding.role.as_str() {
        "admin" => theme.colors.run_succeeded,
        "maintainer" => theme.colors.mauve,
        "operator" => theme.colors.run_active,
        _ => theme.colors.subtext1,
    };
    let safe_name = sanitize_key_segment(&binding.name);
    let label = format!("{} · {scope_text}", binding.role);
    row()
        .key(format!("member-binding-chip-{safe_name}"))
        .role("button")
        .h(24.0)
        .px(8.0)
        .gap(5.0)
        .shrink()
        .min_w(0.0)
        .max_w(220.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.13))
        .border(1.0, tone_border(tone))
        .hover_fill(tone.alpha(0.22))
        .cursor(Cursor::Pointer)
        .focusable(true)
        .help(label.clone())
        .on_press(move |s: &mut AppState| s.request_navigate(target_route.clone()))
        .child(
            text(label)
                .font(theme.kit.ty.small_medium)
                .color(tone)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

fn member_row(
    state: &AppState,
    member: &MemberView,
    member_bindings: &[&RoleBindingView],
    is_last_member: bool,
    idx: usize,
    theme: &UsineTheme,
) -> El {
    let ui = &state.members_ui;
    let member_id = member.id;
    let member_login = member.login.clone();
    let confirming = ui.confirm_remove == Some(member_id);
    let busy = is_last_member || ui.removing.contains(&member_id);
    let date_str = format_member_date(member.added_at, state.deterministic_now_ms.is_some());

    let mut name_row = row().gap(6.0).center_y().flex_wrap().child(
        text(member.login.clone())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text),
    );
    if member.personal_identity == Some(true) {
        name_row = name_row.child(status_pill("Personal", theme.colors.warning, theme));
    }

    let member_col = col()
        .grow(1.7)
        .shrink()
        .min_w(0.0)
        .gap(3.0)
        .child(name_row)
        .child(
            text(format!(
                "GitHub ID {} · Added by {} · {date_str}",
                member.id, member.added_by
            ))
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0)
            .wrap(),
        );

    let bindings_col = if member_bindings.is_empty() {
        col().grow(1.5).shrink().min_w(0.0).child(
            text("No bindings")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        )
    } else {
        let mut chips = row()
            .grow(1.5)
            .shrink()
            .min_w(0.0)
            .gap(6.0)
            .flex_wrap()
            .center_y();
        for binding in member_bindings {
            chips = chips.child(binding_chip(binding, theme));
        }
        chips
    };

    let add_binding_login = member_login.clone();
    let add_binding_btn = Button::new("Add binding")
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .on_press(move |s: &mut AppState| {
            s.request_navigate(Route::InstanceAccess);
            s.entity_editor
                .start_create("binding", None, Some(add_binding_login.clone()));
        })
        .build(&theme.kit)
        .key(format!("member-add-binding-{member_id}"));

    let remove_ctrl = two_step_danger_button(
        &format!("member-remove-{member_id}"),
        "Remove",
        "Confirm removal",
        "Keep member",
        confirming,
        busy,
        move |s: &mut AppState| {
            s.members_ui.confirm_remove = Some(member_id);
            s.members_ui.remove_error = None;
        },
        move |s: &mut AppState| {
            s.members_ui.removing.insert(member_id);
            s.members_ui.remove_error = None;
            s.send(AppCommand::RemoveMember { id: member_id });
        },
        |s: &mut AppState| {
            s.members_ui.confirm_remove = None;
        },
        theme,
    );

    let mut actions_col = row()
        .w(248.0)
        .shrink_by(0.0)
        .gap(6.0)
        .center_y()
        .justify_end()
        .flex_wrap();
    if !confirming {
        actions_col = actions_col.child(add_binding_btn);
    }
    actions_col = actions_col.child(remove_ctrl);

    let mut tr = row()
        .key(format!("member-row-{member_id}"))
        .w_full()
        .px(12.0)
        .py(11.0)
        .gap(14.0)
        .center_y()
        .child(member_col)
        .child(bindings_col)
        .child(actions_col);

    if idx > 0 {
        tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }
    tr
}

fn members_table_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.members_ui;
    let count_pill = status_pill(
        &if ui.members.len() == 1 {
            "1 member".to_owned()
        } else {
            format!("{} members", ui.members.len())
        },
        theme.colors.subtext1,
        theme,
    );

    let mut body = col().key("members-table-body").w_full().gap(12.0);

    if let Some(err) = &ui.remove_error {
        body = body.child(
            Callout::danger()
                .role("alert")
                .title("Could not remove member")
                .description(err.clone())
                .build(&theme.kit)
                .key("members-remove-error"),
        );
    }

    if ui.loading && ui.members.is_empty() {
        body = body.child(loading_skeleton_panel(
            "Loading members…",
            "Fetching enrolled instance members.",
            3,
            theme,
        ));
    } else if let Some(err) = &ui.error {
        body = body
            .child(
                Callout::danger()
                    .role("alert")
                    .title("Could not load members")
                    .description(err.clone())
                    .build(&theme.kit)
                    .key("members-load-error"),
            )
            .child(
                row().child(
                    Button::new("Retry")
                        .icon(&icons::REFRESH)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut AppState| {
                            s.members_ui.loading = true;
                            s.members_ui.error = None;
                            s.send(AppCommand::LoadMembers);
                        })
                        .build(&theme.kit)
                        .key("members-load-retry"),
                ),
            );
    } else if ui.members.is_empty() {
        body = body.child(empty_state(
            &icons::USERS,
            "No members enrolled",
            "Add a GitHub member above to grant sign-in access and configure role bindings.",
            None,
            theme,
        ));
    } else {
        let all_bindings: &[RoleBindingView] = state
            .configuration
            .as_ref()
            .map_or(&[], |cfg| cfg.bindings.as_slice());
        let is_last_member = ui.members.len() <= 1;

        let mut table_inner = col().w_full().min_w(640.0).child(
            row()
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(14.0)
                .corners(inset_header_corners(theme.kit.radius.sm))
                .fill(theme.colors.surface0.alpha(0.32))
                .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                .child(
                    col().grow(1.7).shrink().min_w(160.0).child(
                        text("Member")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0),
                    ),
                )
                .child(
                    col().grow(1.5).shrink().min_w(140.0).child(
                        text("Bindings")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0),
                    ),
                )
                .child(
                    row().w(248.0).shrink_by(0.0).justify_end().child(
                        text("Actions")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0),
                    ),
                ),
        );

        for (idx, member) in ui.members.iter().enumerate() {
            let member_bindings: Vec<&RoleBindingView> = all_bindings
                .iter()
                .filter(|b| b.member == member.id)
                .collect();
            table_inner = table_inner.child(member_row(
                state,
                member,
                &member_bindings,
                is_last_member,
                idx,
                theme,
            ));
        }

        let table = col()
            .key("members-table")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border_layout()
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner));

        body = body.child(table);
    }

    settings_card("Enrolled members", None, Some(count_pill), body, theme)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigurationView, GitHubIdentityView, MemberView, PermissionScope, RoleBindingView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::view;
    use crate::state::{AppState, Route};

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
            .h(900.0)
            .child(view(state, &state.theme, &mut overlays))
    }

    #[test]
    fn members_under_personal_identity_hides_add_form_and_disables_remove_on_last_member() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-members-personal"), Some(tx));
        state.route = Route::Members;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.members_ui.github_identity = Some(GitHubIdentityView::Personal {
            login: "ada".to_owned(),
            source: "gh".to_owned(),
        });
        state.members_ui.members = vec![MemberView {
            id: 7,
            login: "ada".to_owned(),
            added_at: 1_700_000_000_000,
            added_by: "local".to_owned(),
            personal_identity: Some(true),
        }];

        let mut rt = Runtime::new(state, host_view, (1040.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t
                    .contains("This instance acts on GitHub as @ada, so only @ada can sign in"))
        );
        assert!(rt.find("members-add-login-input").is_none());
        assert!(rt.find("members-personal-identity-card").is_some());

        // Clicking Remove on the sole member must stay disabled and not arm confirmation.
        rt.click("member-remove-7-arm");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.members_ui.confirm_remove, None);
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn members_under_app_identity_supports_add_remove_and_add_binding_prefill() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-members-app"), Some(tx));
        state.route = Route::Members;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.members_ui.github_identity = Some(GitHubIdentityView::App {
            login: "usine-bot[bot]".to_owned(),
            app: "usine-bot".to_owned(),
        });
        state.members_ui.members = vec![
            MemberView {
                id: 7,
                login: "ada".to_owned(),
                added_at: 1_700_000_000_000,
                added_by: "local".to_owned(),
                personal_identity: None,
            },
            MemberView {
                id: 42,
                login: "grace".to_owned(),
                added_at: 1_700_000_000_000,
                added_by: "ada".to_owned(),
                personal_identity: None,
            },
        ];
        state.configuration = Some(ConfigurationView {
            bindings: vec![RoleBindingView {
                name: "ada-admin".to_owned(),
                member: 7,
                role: "admin".to_owned(),
                scope: PermissionScope::Instance,
            }],
            ..ConfigurationView::default()
        });
        state.members_ui.add_login = TextEdit::new("linus");

        let mut rt = Runtime::new(state, host_view, (1040.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("admin · Instance")));
        assert!(texts.iter().any(|t| t.contains("No bindings")));

        // Add a new member.
        rt.click("members-add-submit");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected AddMember") {
            AppCommand::AddMember { login } => assert_eq!(login, "linus"),
            _ => panic!("expected AddMember"),
        }

        // Two-step remove second member.
        rt.click("member-remove-42-arm");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.members_ui.confirm_remove, Some(42));

        rt.click("member-remove-42-confirm");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected RemoveMember") {
            AppCommand::RemoveMember { id } => assert_eq!(id, 42),
            _ => panic!("expected RemoveMember"),
        }

        // Click "Add binding" on ada -> navigates to InstanceAccess and pre-arms create with login.
        rt.click("member-add-binding-7");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.route, Route::InstanceAccess);
        assert!(rt.state.entity_editor.creating);
        assert_eq!(
            rt.state.entity_editor.create_kind.as_deref(),
            Some("binding")
        );
        assert_eq!(
            rt.state.entity_editor.create_member_prefill.as_deref(),
            Some("ada")
        );
    }

    #[test]
    fn members_binding_chip_navigates_to_binding_detail_and_error_retry_reloads() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-members-nav"), Some(tx));
        state.route = Route::Members;
        state.members_ui.error = Some("HTTP 500".to_owned());

        let mut rt = Runtime::new(state, host_view, (1040.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        assert!(rt.find("members-load-error").is_some());

        rt.click("members-load-retry");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv().expect("expected LoadMembers"),
            AppCommand::LoadMembers
        ));

        rt.state.members_ui.error = None;
        rt.state.members_ui.loading = false;
        rt.state.members_ui.members = vec![MemberView {
            id: 7,
            login: "ada".to_owned(),
            added_at: 1_700_000_000_000,
            added_by: "local".to_owned(),
            personal_identity: None,
        }];
        rt.state.configuration = Some(ConfigurationView {
            bindings: vec![RoleBindingView {
                name: "ada-core".to_owned(),
                member: 7,
                role: "maintainer".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            }],
            ..ConfigurationView::default()
        });
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        rt.click("member-binding-chip-ada-core");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.route,
            Route::ProjectBinding {
                project: "core".to_owned(),
                binding: "ada-core".to_owned(),
            }
        );
    }
}
