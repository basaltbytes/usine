//! Navigation sidebar construction for `ui::shell`.

use rune::{Cycle, El, Tx, el, row, text};
use rune_kit::shell::{Sidebar, SidebarRow, SidebarSection};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::OperatorView;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{repository_mark_with_pixels, usine_mark_el};
use crate::ui::updates;

const LIVE_DOT_STOPS: &[(f32, f32)] = &[(0.0, 1.0), (0.5, 0.45), (1.0, 1.0)];

pub(super) fn build_sidebar(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let sb = Sidebar::new()
        .label("Navigation")
        .inset(4.0)
        .header_gap(4.0)
        .header_padding(2.0, 10.0)
        .row_gap(2.0);
    if !state.can_read_overview() {
        return sb
            .header(tokens_row(state, theme))
            .footer(connections_row(theme))
            .build(k);
    }

    let brand_style = theme.kit.ty.body_medium;
    let brand_row = row()
        .key("sidebar-brand")
        .w_full()
        .h(32.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(k.radius.md)
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| s.request_navigate_tx(Route::Overview, tx))
        .child(
            row()
                .gap(6.0)
                .center_y()
                .shrink_by(0.0)
                .child(usine_mark_el(18.0, theme))
                .child(text("usine").font(brand_style).color(theme.colors.text)),
        )
        .children(state.server.member_login.as_ref().map(|login| {
            text(format!("@{login}"))
                .font(k.ty.small)
                .color(theme.colors.text_faint)
                .truncate()
                .shrink()
                .min_w(0.0)
        }));

    let overview_sel = state.route == Route::Overview;
    let mut overview_row = SidebarRow::new("Overview")
        .icon(&icons::OVERVIEW)
        .height(30.0)
        .selected(overview_sel)
        .trailing(overview_summary_badges(state, theme))
        .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Overview, tx));
    if overview_sel {
        overview_row = overview_row.title_style(k.ty.ui_medium);
    }
    let overview_row = overview_row.build(k).key("nav-overview");

    let mut sb = sb.header(brand_row).header(overview_row);

    // Essential mode shows Conversations ONLY while supervisor is ready.
    if state.shows_conversations() {
        let unread_count = state.unread_conversations_count();
        let conv_sel = state.route == Route::Conversations;
        let mut conv_row = SidebarRow::new("Conversations")
            .icon(&icons::CONVERSATIONS)
            .height(30.0)
            .selected(conv_sel)
            .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Conversations, tx));
        if conv_sel {
            conv_row = conv_row.title_style(k.ty.ui_medium);
        }
        if unread_count > 0 {
            conv_row = conv_row.badge(unread_count.to_string());
        }
        sb = sb.header(conv_row.build(k).key("nav-conversations"));
    }

    if state.overview.as_ref().is_some_and(|o| o.is_needs_setup()) || state.route == Route::Setup {
        let setup_sel = state.route == Route::Setup;
        let mut setup_row = SidebarRow::new("Setup")
            .icon(&icons::SPARKLES)
            .height(30.0)
            .selected(setup_sel)
            .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Setup, tx));
        if setup_sel {
            setup_row = setup_row.title_style(k.ty.ui_medium);
        }
        sb = sb.header(setup_row.build(k).key("nav-setup"));
    }

    let projects = state.ordered_projects();
    let can_create_project =
        !state.in_setup() && state.shows_view(OperatorView::Configuration) && state.is_admin();
    if !projects.is_empty() || can_create_project {
        let active_proj = state.route.active_project();
        let single_project = projects.len() == 1;
        let mut section = SidebarSection::new("Projects").key("section-projects");
        if can_create_project {
            let new_project_btn = IconButton::new(&icons::PLUS)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("New project")
                .help("New project")
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    s.request_navigate_tx(Route::NewProject, tx);
                })
                .build(k)
                .key("nav-new-project");
            section = section.action(new_project_btn);
        }

        for project in projects {
            let pid = project.project_id().into_owned();
            let is_current = active_proj == Some(pid.as_str());
            let needs = state.project_needs_count(&pid);
            let proj_sel = is_current && matches!(state.route, Route::RunDetail { .. });
            let mut proj_row = SidebarRow::new(project.display_name().to_owned())
                .avatar(repository_mark_with_pixels(
                    &project.repository,
                    16.0,
                    state.owner_avatar_pixels(&project.repository),
                    theme,
                ))
                .height(30.0)
                .selected(proj_sel)
                .on_select({
                    let pid = pid.clone();
                    move |s: &mut AppState, tx| {
                        s.request_navigate_tx(
                            Route::Board {
                                project: pid.clone(),
                            },
                            tx,
                        )
                    }
                });
            if proj_sel {
                proj_row = proj_row.title_style(k.ty.ui_medium);
            }
            if needs > 0 {
                proj_row = proj_row.trailing(
                    text(needs.to_string())
                        .font(theme.tabular_sm())
                        .color(theme.colors.needs_you),
                );
            }
            let mut project_row = proj_row.build(k).key(format!("nav-project-{pid}"));
            if project.repositories.len() > 1 {
                project_row =
                    project_row.help(format!("{} repositories", project.repositories.len()));
            }
            section = section.row(project_row);

            if is_current || single_project {
                section = append_project_subrows(section, state, &pid, theme);
            }
        }
        sb = sb.section(section);
    }

    if !state.in_setup() {
        let show_agents = state.shows_view(OperatorView::Configuration) && state.is_admin();
        let show_workers = state.shows_view(OperatorView::Configuration) && state.is_admin();
        let show_plugins = state.shows_view(OperatorView::Configuration) && state.is_admin();
        let show_members = state.shows_view(OperatorView::Members) && state.is_admin();
        let show_instance_settings = state.shows_view(OperatorView::Configuration);
        if show_agents || show_workers || show_plugins || show_members || show_instance_settings {
            let mut instance_sec = SidebarSection::new("Instance").key("section-instance");
            if show_agents {
                let sel = matches!(state.route, Route::Agents | Route::AgentDetail { .. });
                let mut row_b = SidebarRow::new("Agents")
                    .icon(&icons::ROBOT)
                    .height(28.0)
                    .selected(sel)
                    .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Agents, tx));
                if sel {
                    row_b = row_b.title_style(k.ty.ui_medium);
                }
                instance_sec = instance_sec.row(row_b.build(k).key("nav-agents"));
            }
            if show_workers {
                let sel = matches!(state.route, Route::Workers | Route::WorkerDetail { .. });
                let mut row_b = SidebarRow::new("Workers")
                    .icon(&icons::SERVER)
                    .height(28.0)
                    .selected(sel)
                    .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Workers, tx));
                if sel {
                    row_b = row_b.title_style(k.ty.ui_medium);
                }
                instance_sec = instance_sec.row(row_b.build(k).key("nav-workers"));
            }
            if show_plugins {
                let sel = matches!(state.route, Route::Plugins | Route::PluginDetail { .. });
                let mut row_b = SidebarRow::new("Plugins")
                    .icon(&icons::PLUG)
                    .height(28.0)
                    .selected(sel)
                    .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Plugins, tx));
                if sel {
                    row_b = row_b.title_style(k.ty.ui_medium);
                }
                instance_sec = instance_sec.row(row_b.build(k).key("nav-plugins"));
            }
            if show_members {
                let sel = state.route == Route::Members;
                let mut row_b = SidebarRow::new("Members")
                    .icon(&icons::USERS)
                    .height(28.0)
                    .selected(sel)
                    .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Members, tx));
                if sel {
                    row_b = row_b.title_style(k.ty.ui_medium);
                }
                instance_sec = instance_sec.row(row_b.build(k).key("nav-members"));
            }
            if show_instance_settings {
                let sel = matches!(
                    state.route,
                    Route::InstanceSettings
                        | Route::NewInstanceRule
                        | Route::InstanceRule { .. }
                        | Route::InstanceRepository { .. }
                        | Route::InstanceAccess
                        | Route::InstanceBinding { .. }
                        | Route::InstanceHistory
                );
                let target = if state.is_admin() {
                    Route::InstanceSettings
                } else {
                    Route::InstanceAccess
                };
                let mut row_b = SidebarRow::new("Settings")
                    .icon(&icons::GEAR)
                    .height(28.0)
                    .selected(sel)
                    .on_select(move |s: &mut AppState, tx| {
                        s.request_navigate_tx(target.clone(), tx)
                    });
                if sel {
                    row_b = row_b.title_style(k.ty.ui_medium);
                }
                instance_sec = instance_sec.row(row_b.build(k).key("nav-instance-settings"));
            }
            sb = sb.section(instance_sec);
        }
    }

    let target_label = state.server.remote_origin.clone().unwrap_or_else(|| {
        state
            .server
            .instance_dir
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| state.server.instance_dir.display().to_string())
    });

    let sse_dot_color = if state.sse_live {
        theme.colors.run_succeeded
    } else {
        theme.colors.text_faint
    };
    let mut sse_dot = el()
        .key("sidebar-sse-dot")
        .size(6.0, 6.0)
        .radius(999.0)
        .shrink_by(0.0)
        .fill(sse_dot_color)
        .a11y_hidden();
    if state.sse_live {
        sse_dot = sse_dot.cycle(Cycle {
            period: 2.6,
            phase: 0.0,
            stops: LIVE_DOT_STOPS,
            still: 1.0,
            fps: 12.0,
        });
    }
    let sse_dot_slot = row()
        .size(16.0, 16.0)
        .shrink_by(0.0)
        .center()
        .a11y_hidden()
        .child(sse_dot);
    let status_row = row()
        .key("sidebar-status")
        .w_full()
        .h(26.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .child(sse_dot_slot)
        .child(
            text(if state.sse_live { "Live" } else { "Idle" })
                .font(k.ty.small_medium)
                .color(theme.colors.text_muted)
                .shrink_by(0.0),
        )
        .child(
            text(target_label)
                .font(k.ty.mono)
                .color(theme.colors.text_faint)
                .truncate()
                .shrink()
                .min_w(0.0),
        );

    if !state.in_setup() && state.shows_view(OperatorView::Tokens) {
        sb = sb.footer(tokens_row(state, theme));
    }

    if !state.in_setup()
        && (state.shows_view(OperatorView::Tokens)
            || state.server.remote_origin.is_some()
            || state.server.member_login.is_some())
    {
        let sign_out_row = SidebarRow::new("Sign out")
            .icon(&icons::SIGN_OUT)
            .height(28.0)
            .on_select(|s: &mut AppState, _| s.sign_out_confirm_open = true)
            .build(k)
            .key("nav-sign-out");
        sb = sb.footer(sign_out_row);
    }

    sb = sb.footer(status_row);

    sb = sb.footer(connections_row(theme));
    sb = sb.footer(updates::sidebar_updates_row(state, theme));

    sb.build(k)
}

fn tokens_row(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let tokens_sel = state.route == Route::Tokens;
    let mut tokens_row = SidebarRow::new("Tokens")
        .icon(&icons::KEY)
        .height(28.0)
        .selected(tokens_sel)
        .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Tokens, tx));
    if tokens_sel {
        tokens_row = tokens_row.title_style(k.ty.ui_medium);
    }
    tokens_row.build(k).key("nav-tokens")
}

fn connections_row(theme: &UsineTheme) -> El {
    SidebarRow::new("Connections…")
        .icon(&icons::SERVER)
        .height(28.0)
        .on_select(|s: &mut AppState, _| {
            s.updates_modal_open = false;
            s.add_remote_error = None;
            s.connections_modal_open = true;
        })
        .build(&theme.kit)
        .key("sidebar-connections-btn")
}

fn append_project_subrows(
    section: SidebarSection,
    state: &AppState,
    pid: &str,
    theme: &UsineTheme,
) -> SidebarSection {
    let k = &theme.kit;
    let board_sel = matches!(&state.route, Route::Board { project } if project == pid);
    let tasks_sel = matches!(
        &state.route,
        Route::Tasks { project } | Route::TaskDetail { project, .. } if project == pid
    );
    let loops_sel = matches!(&state.route, Route::Loops { project } if project == pid);
    let p_board = pid.to_owned();
    let p_tasks = pid.to_owned();
    let p_loops = pid.to_owned();

    let mut board_row = SidebarRow::new("Board")
        .icon(&icons::BOARD)
        .depth(1)
        .height(28.0)
        .selected(board_sel)
        .on_select(move |s: &mut AppState, tx| {
            s.request_navigate_tx(
                Route::Board {
                    project: p_board.clone(),
                },
                tx,
            );
        });
    if board_sel {
        board_row = board_row.title_style(k.ty.ui_medium);
    }

    let mut tasks_row = SidebarRow::new("Tasks")
        .icon(&icons::TASKS)
        .depth(1)
        .height(28.0)
        .selected(tasks_sel)
        .on_select(move |s: &mut AppState, tx| {
            s.request_navigate_tx(
                Route::Tasks {
                    project: p_tasks.clone(),
                },
                tx,
            );
        });
    if tasks_sel {
        tasks_row = tasks_row.title_style(k.ty.ui_medium);
    }

    let mut loops_row = SidebarRow::new("Loops")
        .icon(&icons::LOOPS)
        .depth(1)
        .height(28.0)
        .selected(loops_sel)
        .on_select(move |s: &mut AppState, tx| {
            s.request_navigate_tx(
                Route::Loops {
                    project: p_loops.clone(),
                },
                tx,
            );
        });
    if loops_sel {
        loops_row = loops_row.title_style(k.ty.ui_medium);
    }

    let mut section = section
        .row(board_row.build(k).key(format!("nav-board-{pid}")))
        .row(tasks_row.build(k).key(format!("nav-tasks-{pid}")))
        .row(loops_row.build(k).key(format!("nav-loops-{pid}")));

    if state.shows_view(OperatorView::ProjectConfiguration) {
        let settings_sel = matches!(
            &state.route,
            Route::ProjectSettings { project }
                | Route::ProjectRepository { project, .. }
                | Route::ProjectAccess { project }
                | Route::ProjectBinding { project, .. }
                | Route::ProjectHistory { project }
                if project == pid
        );
        let p_settings = pid.to_owned();
        let mut settings_row = SidebarRow::new("Settings")
            .icon(&icons::GEAR)
            .depth(1)
            .height(28.0)
            .selected(settings_sel)
            .on_select(move |s: &mut AppState, tx| {
                s.request_navigate_tx(
                    Route::ProjectSettings {
                        project: p_settings.clone(),
                    },
                    tx,
                );
            });
        if settings_sel {
            settings_row = settings_row.title_style(k.ty.ui_medium);
        }
        section = section.row(
            settings_row
                .build(k)
                .key(format!("nav-project-settings-{pid}")),
        );
    }

    section
}

fn overview_summary_badges(state: &AppState, theme: &UsineTheme) -> El {
    let running = state.running_total();
    let needs = state.needs_you_total();
    let mut box_row =
        row()
            .gap(6.0)
            .center_y()
            .child(
                text(running.to_string())
                    .font(theme.tabular_sm())
                    .color(if running > 0 {
                        theme.colors.run_active
                    } else {
                        theme.colors.text_faint
                    }),
            );
    if needs > 0 {
        box_row = box_row.child(
            text(needs.to_string())
                .font(theme.tabular_sm())
                .color(theme.colors.needs_you),
        );
    }
    box_row
}
