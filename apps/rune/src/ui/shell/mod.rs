//! Top-level application shell: themed `SplitView`, `Sidebar`, `Toolbar`,
//! and global keyboard shortcuts.

mod breadcrumbs;
mod dialogs;
pub(crate) mod inspector;
mod sidebar;
mod status_bar;

pub(crate) use status_bar::HEIGHT as STATUS_BAR_HEIGHT;

use std::time::Duration;

use rune::{
    Align, Cursor, Curve, Cx, Easing, El, Key, KeyEvent, Side, Spring, Tx, col, el, icon, row, text,
};
use rune_kit::shell::{self, PaneMotion, SidebarPeek, SidebarToggle, SplitView, Toolbar};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, IconButton, IconButtonVariant, root};
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::{AppCommand, ServerPhase};

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::palette::page::PageCommands;
use crate::ui::{
    board, boot,
    components::{
        empty_state, keycap, open_external_url, page_header, page_scroll, toast_stack_overlay,
    },
    connections, conversations, first_launch, loops, notification_tray, overview, overview_needs,
    palette, run, settings, setup, task_detail, tasks, updates,
};

/// Main Rune view entry point for `usine-rune`.
pub fn view(state: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.keyboard_focus_only();
    state.live_clocks.begin_frame();
    let mut overlays = Vec::new();
    let body = shell_body(state, cx, &mut overlays);
    let bar_height = if shows_shell(state) {
        STATUS_BAR_HEIGHT
    } else {
        0.0
    };
    if let Some(toasts) = toast_stack_overlay(state, bar_height + 20.0, &state.theme) {
        overlays.push(toasts);
    }
    let tree = root(body, overlays).hover_motion_within(rune::Anim::INSTANT, rune::Anim::INSTANT);
    state.live_clocks.end_frame();
    tree
}

/// The address of the open remote instance, or the folder name of the local one.
fn instance_name(state: &AppState) -> String {
    state.server.remote_origin.clone().unwrap_or_else(|| {
        let dir = &state.server.instance_dir;
        dir.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| dir.display().to_string())
    })
}

/// Whether the window holds the shell, not the version gate or a boot or sign-in screen.
fn shows_shell(state: &AppState) -> bool {
    !state.version_gate.blocks_connection()
        && !state.signed_out
        && (state.server.phase == ServerPhase::Ready || state.overview.is_some())
}

fn shell_body(state: &AppState, cx: &mut Cx<AppState>, overlays: &mut Vec<El>) -> El {
    let theme = &state.theme;
    if state.version_gate.blocks_connection() {
        mount_shell_dialogs(state, overlays);
        return connections::version_gate_view(state, theme);
    }

    if !shows_shell(state) {
        let body = if state.signed_out {
            boot::signed_out_view(state, theme)
        } else if first_launch::is_first_launch(state) {
            first_launch::view(state, theme)
        } else {
            boot::view(state, theme)
        };
        mount_shell_dialogs(state, overlays);
        return body;
    }

    if !state.can_read_overview() {
        let page = if state.route == Route::Tokens {
            settings::tokens::view(state, theme, overlays)
        } else {
            no_project_access(state, theme)
        };
        mount_shell_dialogs(state, overlays);
        let split = split_view(
            state,
            cx,
            page_container(state).child(page),
            Toolbar::new(),
            false,
        );
        return status_bar::under(state, split);
    }

    let (main_body, mut commands) = if state.palette_open && state.run_drawer.is_none() {
        PageCommands::collect(cx, |cx| main_content(state, theme, cx, overlays))
    } else {
        (
            main_content(state, theme, cx, overlays),
            PageCommands::default(),
        )
    };
    let toolbar = build_toolbar(state, theme);

    // Mount floating overlays in strict priority order:
    // page overlays -> ConversationPanel -> RunDrawer -> Board overlays (card menu, cancel dialog,
    // DraggedCard) -> NotificationTray -> CommandPalette -> modal dialogs -> ToastRegion.
    conversations::mount_overlay(state, theme, overlays);
    if state.palette_open && state.run_drawer.is_some() {
        let (_, drawer_commands) =
            PageCommands::collect(cx, |_| run::drawer::mount_overlay(state, theme, overlays));
        commands = drawer_commands;
    } else {
        run::drawer::mount_overlay(state, theme, overlays);
    }
    if let Route::Board { project } = &state.route {
        board::mount_overlays(state, project, theme, overlays);
    }
    notification_tray::mount_overlay(state, theme, overlays);
    if state.palette_open {
        overlays.push(palette::overlay(state, theme, commands));
    }
    mount_shell_dialogs(state, overlays);
    overview_needs::mount_details(state, theme, overlays);
    dialogs::mount_operation_confirm_dialog(state, theme, overlays);

    let unread_indicator = state.needs_you_total() > 0
        || (state.shows_conversations() && state.unread_conversations_count() > 0);
    status_bar::under(
        state,
        split_view(state, cx, main_body, toolbar, unread_indicator),
    )
}

fn mount_shell_dialogs(state: &AppState, overlays: &mut Vec<El>) {
    let theme = &state.theme;
    connections::mount_connections_modal(state, theme, overlays);
    updates::mount_updates_modal(state, theme, overlays);
    sidebar::mount_account_menu(state, theme, overlays);
    dialogs::mount_sign_out_dialog(state, theme, overlays);
    dialogs::mount_entity_leave_guard_dialog(state, theme, overlays);
    loops::mount_leave_guard_dialog(state, theme, overlays);
}

fn split_view(
    state: &AppState,
    cx: &Cx<AppState>,
    main_body: El,
    toolbar: Toolbar,
    unread_indicator: bool,
) -> El {
    let theme = &state.theme;
    let sb = sidebar::build_sidebar(state, theme);
    let split = SplitView::new(main_body)
        .sidebar(&state.sidebar, |s: &mut AppState| &mut s.sidebar, sb)
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .flat_main(true)
        .toolbar_in_panel()
        .sidebar_padding(8.0, 8.0)
        .sidebar_toggle(
            SidebarToggle::new()
                .size(ControlSize::Large)
                .past_lights(14.0)
                .edge(14.0)
                .gap(4.0)
                .in_header(),
        )
        .pane_motion(
            PaneMotion::new()
                .spring(Spring::new(0.28, 0.0))
                .scale_with_width(480.0, 0.14, 0.28)
                .fade_tail(0.14),
        )
        .sidebar_peek(
            SidebarPeek::new()
                .edge(16.0, Duration::from_millis(40))
                .toggle_delay(Duration::from_millis(80))
                .hold(15.0, Duration::from_millis(100))
                .spring(Spring::new(0.18, 0.0)),
        )
        .reduced_motion(cx.is_reduced_motion())
        .build(&theme.kit);
    if !unread_indicator {
        return split;
    }
    // SidebarToggle hardcodes its unread dot's radius.
    split.child(
        el().key("sidebar-toggle-unread")
            .anchored("sidebar-toggle", Side::Right, Align::Start, -5.0)
            .size(7.0, 7.0)
            .radius(999.0)
            .fill(theme.kit.c.bg_accent)
            .opacity(if state.sidebar.is_open() { 0.0 } else { 1.0 })
            .opacity_motion(Curve::tween(0.15, Easing::EASE_IN_OUT))
            .inert()
            .a11y_hidden(),
    )
}

/// Returns whether a dialog covers the page.
fn shell_dialog_open(state: &AppState) -> bool {
    state.entity_editor.leave_guard.is_some()
        || state.loops_ui.leave_guard.is_some()
        || state.connections_modal_open
        || state.updates_modal_open
        || state.sign_out_confirm_open
        || state.pending_operation_confirm.is_some()
        || state.need_details_id.is_some()
}

fn dismiss_shell_dialog(state: &mut AppState) -> bool {
    if std::mem::take(&mut state.sidebar_ui.account_menu_open) {
        return true;
    }
    if state.entity_editor.leave_guard.take().is_some()
        || state.loops_ui.leave_guard.take().is_some()
    {
        return true;
    }
    if state.connections_modal_open {
        state.connections_modal_open = false;
        state.add_remote_error = None;
        return true;
    }
    if state.updates_modal_open {
        state.updates_modal_open = false;
        return true;
    }
    if state.sign_out_confirm_open {
        if !state.signing_out {
            state.sign_out_confirm_open = false;
        }
        return true;
    }
    false
}

/// Global keyboard shortcut handler for `usine-rune`.
pub fn on_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if shell::is_sidebar_toggle(ev) {
        state.sidebar_ui.account_menu_open = false;
        state.sidebar.toggle();
        return true;
    }

    if inspector::handle_key(state, ev, tx) {
        return true;
    }

    if !state.can_read_overview() {
        return ev.key == Key::Escape && dismiss_shell_dialog(state);
    }

    if ev.is_command('k') {
        state.palette_open = !state.palette_open;
        if state.palette_open {
            state.sidebar_ui.account_menu_open = false;
            state.connections_modal_open = false;
            state.updates_modal_open = false;
            state.sign_out_confirm_open = false;
            state.notification_tray_open = false;
            state.tray_confirm_cancel = None;
            state.close_conversation_panel();
            state.tasks_pool_popover = None;
            state.board_ui.open_menu_item = None;
            state.board_ui.open_menu_sub = None;
            if let Some(rs) = state.active_run.as_mut() {
                rs.resume_popover_session = None;
            }
            if let Some(ts) = state.active_task.as_mut() {
                ts.move_menu_open = false;
                ts.step_menu_run = None;
                ts.walkthrough.picker_open = false;
            }
            state.palette_query = rune::TextEdit::default();
            state.palette_query.focused = true;
            state.palette_index = 0;
        }
        return true;
    }

    if state.palette_open {
        if ev.key == Key::Escape {
            state.palette_open = false;
            return true;
        }
        return false;
    }

    if ev.key == Key::Escape {
        if state.pending_operation_confirm.is_some() {
            state.pending_operation_confirm = None;
            return true;
        }
        if state.need_details_id.take().is_some() || dismiss_shell_dialog(state) {
            return true;
        }
        if state.notification_tray_open {
            state.notification_tray_open = false;
            state.tray_confirm_cancel = None;
            return true;
        }
        if let Some(drawer) = state.run_drawer.as_mut() {
            if drawer.actions_more_open {
                drawer.actions_more_open = false;
                return true;
            }
            if drawer.usage_open {
                drawer.usage_open = false;
                return true;
            }
            if drawer.confirm_cancel {
                drawer.confirm_cancel = false;
                return true;
            }
            if let Some(form) = drawer.editing.as_mut() {
                if form.agent_select.is_open() {
                    form.agent_select.close();
                    return true;
                }
                drawer.editing = None;
                return true;
            }
            state.close_run_drawer();
            return true;
        }
        if state.conversation_panel.open && conversations::handle_key(state, ev, tx) {
            return true;
        }
        if state.board_ui.confirm_cancel.is_some() {
            state.board_ui.confirm_cancel = None;
            return true;
        }
        if state.board_ui.open_menu_item.is_some() {
            state.board_ui.open_menu_item = None;
            state.board_ui.open_menu_sub = None;
            return true;
        }
        if matches!(state.route, Route::RunDetail { .. })
            && let Some(rs) = state.active_run.as_mut()
        {
            if rs.resume_popover_session.is_some() {
                rs.resume_popover_session = None;
                return true;
            }
            if rs.actions_more_open {
                rs.actions_more_open = false;
                return true;
            }
            if rs.usage_open {
                rs.usage_open = false;
                return true;
            }
            if rs.confirm_cancel {
                rs.confirm_cancel = false;
                return true;
            }
            if let Some(form) = rs.editing.as_mut() {
                if form.agent_select.is_open() {
                    form.agent_select.close();
                    return true;
                }
                rs.editing = None;
                return true;
            }
        }
        if matches!(state.route, Route::Tasks { .. }) && state.tasks_pool_popover.is_some() {
            state.tasks_pool_popover = None;
            return true;
        }
        if matches!(state.route, Route::TaskDetail { .. })
            && let Some(ts) = state.active_task.as_mut()
        {
            if ts.dismiss_review() {
                return true;
            }
            if ts.confirm_merge_pr.is_some() {
                ts.confirm_merge_pr = None;
                return true;
            }
            if ts.move_menu_open {
                ts.move_menu_open = false;
                return true;
            }
            if ts.walkthrough.picker_open {
                ts.walkthrough.picker_open = false;
                return true;
            }
            if ts.step_menu_run.is_some() {
                ts.step_menu_run = None;
                return true;
            }
            if ts.step_confirm_cancel.is_some() {
                ts.step_confirm_cancel = None;
                return true;
            }
            if let Some((_, form)) = ts.step_editing.as_mut() {
                if form.agent_select.is_open() {
                    form.agent_select.close();
                    return true;
                }
                ts.step_editing = None;
                return true;
            }
        }
        if state.overview_confirm_cancel.is_some() {
            state.overview_confirm_cancel = None;
            return true;
        }
    }

    if (state.conversation_panel.open || state.route == Route::Conversations)
        && state.run_drawer.is_none()
        && conversations::handle_key(state, ev, tx)
    {
        return true;
    }

    if matches!(state.route, Route::Loops { .. }) && loops::handle_key(state, ev, tx) {
        return true;
    }

    if ev.key == Key::Escape && state.lane_move_open.is_some() {
        state.lane_move_open = None;
        return true;
    }

    if ev.is_command('r') && !ev.mods.shift {
        state.send(AppCommand::RefreshAll);
        return true;
    }

    if !shell_dialog_open(state) && conversations::handle_shortcut(state, ev, tx) {
        return true;
    }

    if ev.is_command('1') {
        state.request_navigate_tx(Route::Overview, tx);
        return true;
    }

    false
}

/// Global key-release handler for `usine-rune` (releases held Space-pan shield on Loops canvas).
pub fn on_key_up(state: &mut AppState, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if matches!(state.route, Route::Loops { .. }) {
        return loops::handle_key_up(state, ev);
    }
    false
}

fn main_content(
    state: &AppState,
    theme: &UsineTheme,
    cx: &mut Cx<AppState>,
    overlays: &mut Vec<El>,
) -> El {
    let page = if let Some(op_view) = state.route.operator_view()
        && !state.shows_view(op_view)
    {
        page_not_shown_view(state, op_view, theme)
    } else if !state.can_access_route(&state.route) {
        access_restricted_view(theme)
    } else {
        match &state.route {
            Route::Overview => overview::view(state, theme),
            Route::Board { project } => board::view(state, project, theme, overlays),
            Route::Tasks { project } => tasks::view(state, project, theme, overlays),
            Route::TaskDetail {
                project,
                repository,
                number,
            } => task_detail::view(state, project, repository, *number, theme, overlays),
            Route::RunDetail { project, run_id } => {
                run::detail::view(state, project.as_deref(), run_id, theme, overlays)
            }
            Route::Loops { project } => loops::view(state, project, theme, cx, overlays),
            Route::Conversations => conversations::view(state, theme),
            Route::Setup => setup::view(state, theme),
            Route::NewProject => settings::project::new_project_view(state, theme, overlays),
            Route::ProjectSettings { project } => {
                settings::project::settings_view(state, project, theme, overlays)
            }
            Route::ProjectRepository {
                project,
                repository,
            } => settings::repository::project_repository_view(
                state, project, repository, theme, overlays,
            ),
            Route::ProjectAccess { project } => {
                settings::access::project_access_view(state, project, theme, overlays)
            }
            Route::ProjectBinding { project, binding } => {
                settings::access::project_binding_view(state, project, binding, theme, overlays)
            }
            Route::ProjectHistory { project } => {
                settings::history::project_history_view(state, project, theme, overlays)
            }
            Route::Agents => settings::agents::list_view(state, theme, overlays),
            Route::AgentDetail { agent } => {
                settings::agents::detail_view(state, agent, theme, overlays)
            }
            Route::Workers => settings::workers::list_view(state, theme, overlays),
            Route::WorkerDetail { worker } => {
                settings::workers::detail_view(state, worker, theme, overlays)
            }
            Route::Plugins => settings::plugins::list_view(state, theme, overlays),
            Route::PluginDetail { name } => {
                settings::plugins::detail_view(state, name, theme, overlays)
            }
            Route::Members => settings::members::view(state, theme, overlays),
            Route::InstanceSettings => settings::instance::settings_view(state, theme, overlays),
            Route::NewInstanceRule | Route::InstanceRule { .. } => {
                settings::instance::rule_view(state, theme)
            }
            Route::InstanceRepository { repository } => {
                settings::repository::instance_repository_view(state, repository, theme, overlays)
            }
            Route::InstanceAccess => settings::access::instance_access_view(state, theme, overlays),
            Route::InstanceBinding { binding } => {
                settings::access::instance_binding_view(state, binding, theme, overlays)
            }
            Route::InstanceHistory => {
                settings::history::instance_history_view(state, theme, overlays)
            }
            Route::Tokens => settings::tokens::view(state, theme, overlays),
        }
    };

    let mut container = page_container(state);
    if state.in_setup() && state.route != Route::Setup {
        container = container.child(
            row()
                .key("setup-banner")
                .w_full()
                .px(24.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
                .fill(theme.colors.run_waiting.alpha(0.12))
                .child(
                    text("GitHub not connected.")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text),
                )
                .child(
                    Button::new("Finish setup")
                        .control_size(ControlSize::Small)
                        .on_press_tx(|state: &mut AppState, tx| {
                            state.request_navigate_tx(Route::Setup, tx)
                        })
                        .build(&theme.kit)
                        .key("finish-setup"),
                ),
        );
    }

    if let Some(err) = &state.error_banner {
        container = container.child(
            col().w_full().px(24.0).pt(12.0).child(
                Callout::danger()
                    .role("alert")
                    .title("Connection notice")
                    .description(err.clone())
                    .on_close(|s: &mut AppState| s.error_banner = None)
                    .build(&theme.kit)
                    .key("shell-error-banner"),
            ),
        );
    }

    container.child(page)
}

fn page_container(state: &AppState) -> El {
    let theme = &state.theme;
    let mut container = col()
        .key("page-container")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        // The main pane draws a line on its left edge beside an open sidebar, and this container
        // one under the toolbar. Both are rings inside their box, so a page with its own fill
        // would paint over them: pages lay out inside both lines.
        .pl(if state.sidebar.is_open() { 1.0 } else { 0.0 })
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .border_layout();

    if let Some(banner) = connections::version_compatibility_banner(state, theme) {
        container = container.child(banner);
    }

    container
}

fn build_toolbar(state: &AppState, theme: &UsineTheme) -> Toolbar {
    let lead = breadcrumbs::build_breadcrumbs(state, theme);

    let palette_btn = Button::new("Jump")
        .icon(&icons::SEARCH)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .trailing(keycap("⌘K", theme))
        .on_press(|s: &mut AppState| {
            s.notification_tray_open = false;
            s.tray_confirm_cancel = None;
            s.close_conversation_panel();
            s.tasks_pool_popover = None;
            s.board_ui.open_menu_item = None;
            s.board_ui.open_menu_sub = None;
            if let Some(rs) = s.active_run.as_mut() {
                rs.resume_popover_session = None;
            }
            if let Some(ts) = s.active_task.as_mut() {
                ts.move_menu_open = false;
                ts.step_menu_run = None;
                ts.walkthrough.picker_open = false;
            }
            s.palette_open = true;
            s.palette_query = rune::TextEdit::default();
            s.palette_query.focused = true;
            s.palette_index = 0;
        })
        .build(&theme.kit)
        .key("toolbar-palette");

    let mut tb = Toolbar::new().leading(lead).trailing(palette_btn);

    if state.shows_conversations() {
        let unread_count = state.unread_conversations_count();
        let active = state.conversation_panel.open || state.route == Route::Conversations;
        let label = if unread_count == 0 {
            "Ask the supervisor".to_owned()
        } else {
            format!("Ask the supervisor, {unread_count} unread")
        };
        let mut conv_btn = row()
            .key("toolbar-conversations")
            .role("button")
            .h(30.0)
            .px(8.0)
            .gap(4.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .fill(if active {
                theme.colors.surface
            } else {
                rune::Color::TRANSPARENT
            })
            .hover(theme.colors.surface)
            .cursor(Cursor::Pointer)
            .label(label.clone())
            .help(label)
            .on_press(|s: &mut AppState| s.toggle_conversation_panel())
            .child(icon(&icons::CONVERSATIONS, 15.0).color(if active {
                theme.colors.text
            } else {
                theme.colors.text_secondary
            }));
        if unread_count > 0 {
            conv_btn = conv_btn.child(crate::ui::components::count_pill(
                unread_count,
                theme.colors.accent,
                true,
                theme,
            ));
        }
        tb = tb.trailing(conv_btn);
    }

    tb = tb.trailing(notification_tray::bell_button(state, theme));

    let refresh_btn = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label("Refresh")
        .help("Refresh factory state")
        .shortcut("⌘R")
        .on_press(|s: &mut AppState| s.send(AppCommand::RefreshAll))
        .build(&theme.kit)
        .key("toolbar-refresh");
    tb = tb.trailing(refresh_btn);

    if let Some(url) = state.server.url.clone() {
        let open_browser = IconButton::new(&icons::EXTERNAL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .label("Open in browser")
            .help("Open web interface in browser")
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
            .build(&theme.kit)
            .key("toolbar-open-browser");
        tb = tb.trailing(open_browser);
    }

    tb
}

fn page_not_shown_view(state: &AppState, view: OperatorView, theme: &UsineTheme) -> El {
    let description = if view == OperatorView::Conversations && !state.is_supervisor_ready() {
        "Conversations appear once the supervisor is ready."
    } else {
        "Hidden in essential mode. Show all pages in instance settings to open this view."
    };

    col()
        .key("page-not-shown")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(24.0)
        .center()
        .child(
            col().w_full().max_w(520.0).child(empty_state(
                &icons::SHIELD,
                "Page not shown",
                description,
                Some(
                    Button::new("Back to Overview")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                            s.request_navigate_tx(Route::Overview, tx)
                        })
                        .build(&theme.kit)
                        .key("page-not-shown-overview-btn"),
                ),
                theme,
            )),
        )
}

fn no_project_access(state: &AppState, theme: &UsineTheme) -> El {
    let description = text(
        "Ask an instance admin to grant you a role. You can still manage your tokens or sign out.",
    )
    .font(theme.kit.ty.ui)
    .color(theme.colors.text_muted)
    .wrap()
    .w_full();
    let content = col()
        .items_start()
        .child(page_header(
            state,
            text("No project access"),
            None,
            Some(description),
            None,
            theme,
        ))
        .child(
            Button::new("Tokens")
                .variant(ButtonVariant::Contrast)
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    s.request_navigate_tx(Route::Tokens, tx)
                })
                .build(&theme.kit)
                .key("no-access-tokens"),
        );
    page_scroll("no-project-access", content, theme)
}

fn access_restricted_view(theme: &UsineTheme) -> El {
    col()
        .key("access-restricted")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(24.0)
        .center()
        .child(
            col().w_full().max_w(520.0).child(empty_state(
                &icons::SHIELD,
                "Access restricted",
                "Your account does not have permission to open this page.",
                Some(
                    Button::new("Back to Overview")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                            s.request_navigate_tx(Route::Overview, tx)
                        })
                        .build(&theme.kit)
                        .key("access-restricted-overview-btn"),
                ),
                theme,
            )),
        )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use tokio::sync::mpsc;

    use crate::state::{AppState, Route, scenes};
    use crate::ui::{on_key, view};

    fn run_scene(scene_name: &str) -> Runtime<AppState> {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-shell-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == scene_name)
            .unwrap_or_else(|| panic!("scene `{scene_name}` should exist"));
        setup_fn(&mut state);

        let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt
    }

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

    #[test]
    fn task_detail_uses_top_breadcrumbs_and_omits_redundant_back_bar() {
        let rt = run_scene("task");
        let texts = collect_text(&rt);

        assert!(
            texts.iter().any(|t| t == "Issue #142"),
            "TaskDetail active breadcrumb must format as Issue #142; got: {texts:?}"
        );
        assert!(
            !texts.iter().any(|t| t == "/"),
            "Breadcrumbs must use chevron icons instead of literal '/' separators"
        );
        assert!(rt.find("task-detail-back-bar").is_none());
        assert!(rt.find("task-back-board").is_none());
        assert!(rt.find("task-back-tasks").is_none());
    }

    #[test]
    fn run_detail_shows_clickable_task_breadcrumb_and_omits_redundant_back_button() {
        let mut rt = run_scene("run");
        let texts = collect_text(&rt);

        assert!(
            rt.find("run-back-btn").is_none(),
            "RunDetail must not render redundant Back to board/overview button"
        );
        assert!(
            rt.find("run-detail-back-bar").is_none(),
            "RunDetail loading view must not render redundant back bar"
        );
        assert!(
            rt.find("breadcrumb-run-task").is_some(),
            "RunDetail must show clickable middle Task breadcrumb when run resolves a task"
        );
        assert!(
            texts.iter().any(|t| t == "Issue #142"),
            "RunDetail middle breadcrumb must format resolved task as Issue #142"
        );
        assert!(
            texts.iter().any(|t| t.starts_with("Run ")),
            "RunDetail active breadcrumb must show Run <short-id>"
        );

        let (x, y) = rt
            .find("breadcrumb-run-task")
            .expect("breadcrumb-run-task visible");
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);

        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "core".to_owned(),
                repository: "acme/core".to_owned(),
                number: 142,
            }
        );
    }

    #[test]
    fn operation_action_handles_refusal_immediate_dispatch_and_confirm_dialog() {
        use serde_json::{Map, json};
        use usine_rune_core::api::types::{Action, Can, Message};
        use usine_rune_core::commands::{AppCommand, BackendEvent};

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-shell-op-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .expect("overview scene");
        setup_fn(&mut state);
        while rx.try_recv().is_ok() {}

        let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();

        let mut params = Map::new();
        params.insert("scope".to_owned(), json!("all"));

        // 1. Refused operation pushes an error toast and dispatches nothing.
        let refused_action = Action::Operation {
            label: "Sync webhooks".to_owned(),
            operation: "github.sync_webhooks".to_owned(),
            parameters: params.clone(),
            repository: Some("acme/core".to_owned()),
            confirm: true,
            can: Can::refused(Message {
                code: "forbidden".to_owned(),
                data: json!({}),
                message: "Admin permission required.".to_owned(),
            }),
        };
        rt.update(|s, rtx| s.trigger_operation_action(refused_action.clone(), rtx));
        rt.frame(1.0 / 60.0);
        assert!(rt.state.pending_operation_confirm.is_none());
        assert!(rx.try_recv().is_err());
        assert!(
            rt.state
                .toast_stack
                .entries()
                .iter()
                .any(|t| t.options.is_error && t.options.title == "Admin permission required.")
        );

        // 2. Non-confirmed operation dispatches AppCommand::CallOperation immediately.
        let immediate_action = Action::Operation {
            label: "Refresh source".to_owned(),
            operation: "github.poll".to_owned(),
            parameters: params.clone(),
            repository: Some("acme/core".to_owned()),
            confirm: false,
            can: Can::allowed(),
        };
        rt.update(|s, rtx| s.trigger_operation_action(immediate_action.clone(), rtx));
        rt.frame(1.0 / 60.0);
        assert!(rt.state.pending_operation_confirm.is_none());
        let cmd = rx.try_recv().expect("immediate CallOperation command");
        let AppCommand::CallOperation {
            request_id: id1, ..
        } = cmd
        else {
            panic!("expected operation")
        };
        assert!(matches!(
            cmd,
            AppCommand::CallOperation {
                ref operation,
                ref label,
                ref repository,
                ..
            } if operation == "github.poll"
                && label == "Refresh source"
                && repository.as_deref() == Some("acme/core")
        ));

        rt.update(|s, rtx| {
            s.apply_backend_event(
                BackendEvent::OperationResult {
                    request_id: id1,
                    operation: "github.poll".to_owned(),
                    label: "Refresh source".to_owned(),
                    result: Err("upstream timeout".to_owned()),
                },
                rtx,
            );
        });

        // 3. Confirmed operation opens dialog; Cancel clears without dispatching.
        let confirmed_action = Action::Operation {
            label: "Reset source cursor".to_owned(),
            operation: "github.reset_cursor".to_owned(),
            parameters: params.clone(),
            repository: Some("acme/core".to_owned()),
            confirm: true,
            can: Can::allowed(),
        };
        rt.update(|s, rtx| s.trigger_operation_action(confirmed_action.clone(), rtx));
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        assert!(rt.find("operation-confirm-cancel-btn").is_some());
        assert!(rt.find("operation-confirm-submit-btn").is_some());
        assert!(rx.try_recv().is_err());

        let (cx, cy) = rt
            .find("operation-confirm-cancel-btn")
            .expect("cancel button");
        rt.pointer_down(cx, cy);
        rt.pointer_up(cx, cy);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.pending_operation_confirm.is_none());
        assert!(rx.try_recv().is_err());

        // 4. Re-open and Confirm -> dispatches CallOperation & clears pending state.
        rt.update(|s, rtx| s.trigger_operation_action(confirmed_action.clone(), rtx));
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        let (sx, sy) = rt
            .find("operation-confirm-submit-btn")
            .expect("submit button");
        rt.pointer_down(sx, sy);
        rt.pointer_up(sx, sy);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.pending_operation_confirm.is_none());
        let cmd = rx.try_recv().expect("confirmed CallOperation command");
        let AppCommand::CallOperation {
            request_id: id2, ..
        } = cmd
        else {
            panic!("expected operation")
        };
        assert!(matches!(
            cmd,
            AppCommand::CallOperation {
                ref operation,
                ref label,
                ref repository,
                ..
            } if operation == "github.reset_cursor"
                && label == "Reset source cursor"
                && repository.as_deref() == Some("acme/core")
        ));

        // 5. OperationResult events surface success and error toasts.
        rt.update(|s, rtx| {
            s.apply_backend_event(
                BackendEvent::OperationResult {
                    request_id: id2,
                    operation: "github.reset_cursor".to_owned(),
                    label: "Reset source cursor".to_owned(),
                    result: Ok(Message {
                        code: "ok".to_owned(),
                        data: json!({}),
                        message: "Cursor reset for acme/core.".to_owned(),
                    }),
                },
                rtx,
            );
        });
        assert!(
            rt.state
                .toast_stack
                .entries()
                .iter()
                .any(|t| !t.options.is_error && t.options.title == "Cursor reset for acme/core.")
        );
        assert!(rt.state.toast_stack.entries().iter().any(|t| {
            t.options.is_error && t.options.title == "Refresh source failed: upstream timeout"
        }));
    }
}
