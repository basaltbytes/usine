//! Top-level application shell: Catppuccin Mocha `SplitView`, `Sidebar`, `Toolbar`,
//! and global keyboard shortcuts.

use std::time::Duration;

use rune::{
    Cursor, Cx, Cycle, El, Key, KeyEvent, MotionIntent, Span, Spring, TextStyle,
    Tx, col, el, icon, row, text,
};
use rune_kit::shell::{
    self, PaneMotion, Sidebar, SidebarPeek, SidebarRow, SidebarSection, SidebarToggle, SplitView,
    Toolbar,
};
use rune_kit::{
    Button, ButtonVariant, Callout, ControlSize, Dialog, IconButton, IconButtonVariant, root,
};
use usine_rune_core::api::types::{
    FactoryOverview, OperatorView, is_pr_kind, repository_project_slug,
};
use usine_rune_core::commands::{AppCommand, ServerPhase};

use crate::state::{AppState, PendingEditorLeave, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::{
    board, boot,
    components::{
        empty_state, keycap, open_external_url, repository_mark_with_pixels, toast_stack_overlay,
        usine_mark_el,
    },
    conversations, connections, first_launch, loops, notification_tray, overview, palette, run_detail, run_drawer,
    run_parts, settings, setup, task_detail, tasks, updates,
};

const LIVE_DOT_STOPS: &[(f32, f32)] = &[(0.0, 1.0), (0.5, 0.45), (1.0, 1.0)];

/// Main Rune view entry point for `usine-rune`.
pub fn view(state: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.keyboard_focus_only();
    state.live_clocks.begin_frame();
    let theme = &state.theme;
    let mut overlays = Vec::new();

    if state.version_gate.blocks_connection() {
        let body = connections::version_gate_view(state, theme, &mut overlays);
        updates::mount_updates_modal(state, theme, &mut overlays);
        mount_sign_out_dialog(state, theme, &mut overlays);
        if let Some(toasts) = toast_stack_overlay(state, theme) {
            overlays.push(toasts);
        }
        let tree = root(body, overlays)
            .hover_motion_within(rune::Anim::INSTANT, rune::Anim::INSTANT);
        state.live_clocks.end_frame();
        return tree;
    }

    if state.signed_out || (state.server.phase != ServerPhase::Ready && state.overview.is_none()) {
        let body = if state.signed_out {
            boot::signed_out_view(state, theme)
        } else if first_launch::is_first_launch(state) {
            first_launch::view(state, theme)
        } else {
            boot::view(state, theme)
        };
        connections::mount_connections_modal(state, theme, &mut overlays);
        updates::mount_updates_modal(state, theme, &mut overlays);
        mount_sign_out_dialog(state, theme, &mut overlays);
        if let Some(toasts) = toast_stack_overlay(state, theme) {
            overlays.push(toasts);
        }
        let tree = root(body, overlays)
            .hover_motion_within(rune::Anim::INSTANT, rune::Anim::INSTANT);
        state.live_clocks.end_frame();
        return tree;
    }

    let main_body = main_content(state, theme, cx, &mut overlays);
    let toolbar = build_toolbar(state, theme);
    let sb = build_sidebar(state, theme);

    // Mount floating overlays in strict priority order:
    // page overlays -> ConversationPanel -> RunDrawer -> Board overlays (card menu, cancel dialog,
    // DraggedCard) -> NotificationTray -> CommandPalette -> ToastRegion.
    conversations::mount_overlay(state, theme, &mut overlays);
    run_drawer::mount_overlay(state, theme, &mut overlays);
    if let Route::Board { project } = &state.route {
        board::mount_overlays(state, project, theme, &mut overlays);
    }
    notification_tray::mount_overlay(state, theme, &mut overlays);
    if state.palette_open {
        overlays.push(palette::overlay(state, theme));
    }
    connections::mount_connections_modal(state, theme, &mut overlays);
    updates::mount_updates_modal(state, theme, &mut overlays);
    mount_sign_out_dialog(state, theme, &mut overlays);
    mount_entity_leave_guard_dialog(state, theme, &mut overlays);
    mount_operation_confirm_dialog(state, theme, &mut overlays);
    if let Some(toasts) = toast_stack_overlay(state, theme) {
        overlays.push(toasts);
    }

    let unread_indicator = state.needs_you_total() > 0
        || (state.shows_conversations()
            && state.conversations.iter().any(|c| c.unread == Some(true)));

    let shell = SplitView::new(main_body)
        .sidebar(&state.sidebar, |s: &mut AppState| &mut s.sidebar, sb)
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .flat_main(true)
        .toolbar_in_panel()
        .sidebar_padding(12.0, 8.0)
        .sidebar_toggle(
            SidebarToggle::new()
                .size(ControlSize::Large)
                .past_lights(14.0)
                .edge(14.0)
                .gap(4.0)
                .in_header()
                .unread(unread_indicator),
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

    let tree = root(shell, overlays)
        .hover_motion_within(rune::Anim::INSTANT, rune::Anim::INSTANT);
    state.live_clocks.end_frame();
    tree
}

/// Global keyboard shortcut handler for `usine-rune`.
pub fn on_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if shell::is_sidebar_toggle(ev) {
        state.sidebar.toggle();
        return true;
    }

    if ev.is_command('k') {
        state.palette_open = !state.palette_open;
        if state.palette_open {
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
        return palette::handle_key(state, ev, tx);
    }

    if ev.key == Key::Escape {
        if state.pending_operation_confirm.is_some() {
            state.pending_operation_confirm = None;
            return true;
        }
        if state.entity_editor.leave_guard.is_some() {
            state.entity_editor.leave_guard = None;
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
                run_detail::view(state, project.as_deref(), run_id, theme, overlays)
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

    let mut container = col()
        .key("page-container")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

    if let Some(banner) = connections::version_compatibility_banner(state, theme) {
        container = container.child(banner);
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

fn build_toolbar(state: &AppState, theme: &UsineTheme) -> Toolbar {
    let lead = build_breadcrumbs(state, theme);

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
            .gap(5.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .fill(if active {
                theme.colors.surface0
            } else {
                rune::Color::TRANSPARENT
            })
            .hover(theme.colors.surface0)
            .cursor(Cursor::Pointer)
            .label(label.clone())
            .help(label)
            .on_press(|s: &mut AppState| s.toggle_conversation_panel())
            .child(
                icon(&icons::CONVERSATIONS, 15.0).color(if active {
                    theme.colors.text
                } else {
                    theme.colors.subtext1
                }),
            );
        if unread_count > 0 {
            conv_btn = conv_btn.child(
                row()
                    .h(16.0)
                    .px(5.0)
                    .center()
                    .radius(999.0)
                    .fill(theme.colors.mauve)
                    .child(
                        text(unread_count.to_string())
                            .font(theme.tabular_sm())
                            .color(theme.colors.crust),
                    ),
            );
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

fn breadcrumb_link(label: String, target: Route, theme: &UsineTheme) -> El {
    row()
        .role("button")
        .shrink()
        .min_w(0.0)
        .px(4.0)
        .py(2.0)
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0)
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.request_navigate_tx(target.clone(), tx);
        })
        .child(
            text(label)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

fn breadcrumb_project_link(project_id: &str, state: &AppState, theme: &UsineTheme) -> El {
    let proj = state.project_by_id(project_id);
    let label = proj
        .map(|p| p.display_name().to_owned())
        .unwrap_or_else(|| project_id.to_owned());
    let repo_mark = proj.map(|p| {
        repository_mark_with_pixels(
            &p.repository,
            16.0,
            state.owner_avatar_pixels(&p.repository),
            theme,
        )
    });
    let target = Route::Board {
        project: project_id.to_owned(),
    };
    row()
        .role("button")
        .shrink()
        .min_w(0.0)
        .px(4.0)
        .py(2.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0)
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.request_navigate_tx(target.clone(), tx);
        })
        .children(repo_mark)
        .child(
            text(label)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

fn breadcrumb_sep(theme: &UsineTheme) -> El {
    icon(&icons::CHEVRON_RIGHT, 12.0)
        .color(theme.colors.overlay0)
        .a11y_hidden()
}

fn format_item_crumb_label(kind: &str, number: u64) -> String {
    if is_pr_kind(kind) {
        format!("Pull request #{number}")
    } else {
        format!("Issue #{number}")
    }
}

fn resolve_task_crumb_label(state: &AppState, repository: &str, number: u64) -> String {
    if let Some(active) = state.active_task.as_ref().filter(|t| {
        t.key.repository.eq_ignore_ascii_case(repository) && t.key.number == number
    }) && let Some(task) = &active.task
        && let Some(item) = task
            .items
            .iter()
            .find(|i| i.number == number)
            .or_else(|| task_detail::header::origin_item(task))
    {
        return format_item_crumb_label(&item.kind, number);
    }

    if let Some(overview) = &state.overview {
        let identities = match overview {
            FactoryOverview::Ready { identities, .. }
            | FactoryOverview::NeedsSetup { identities, .. } => identities,
        };
        for id in identities {
            if !id.repository.eq_ignore_ascii_case(repository) {
                continue;
            }
            if let Some(member) = id.items.iter().find(|m| m.number == number) {
                return format_item_crumb_label(&member.kind, number);
            }
            if id.number == number {
                return format_item_crumb_label(&id.kind, number);
            }
        }
    }

    for proj in state.ordered_projects() {
        let pid = proj.project_id();
        for lane in &proj.board.lanes {
            let folded_items = state
                .folded_lanes
                .get(&(pid.as_ref().to_owned(), lane.id().to_owned()))
                .map(|f| f.items.as_slice())
                .unwrap_or(&[]);
            for card in lane.items().iter().chain(folded_items.iter()) {
                if !card.repository.eq_ignore_ascii_case(repository) {
                    continue;
                }
                if let Some(member) = card.items.iter().find(|m| m.number == number) {
                    return format_item_crumb_label(&member.kind, number);
                }
                if card.number == number {
                    return format_item_crumb_label(&card.kind, number);
                }
            }
        }
    }

    format!("#{number}")
}

struct RunCrumbTask {
    kind: String,
    number: u64,
    repository: String,
}

fn resolve_item_key_crumb(
    state: &AppState,
    item_key: &str,
    fallback_repo: &str,
    pull_request_url: Option<&str>,
) -> Option<RunCrumbTask> {
    if let Some(overview) = &state.overview {
        let identities = match overview {
            FactoryOverview::Ready { identities, .. }
            | FactoryOverview::NeedsSetup { identities, .. } => identities,
        };
        if let Some(id) = identities.iter().find(|id| {
            id.item_key == item_key || id.items.iter().any(|m| m.item_key == item_key)
        }) {
            if let Some(origin) = id
                .items
                .iter()
                .filter(|m| !is_pr_kind(&m.kind))
                .min_by_key(|m| m.number)
                .or_else(|| id.items.iter().min_by_key(|m| m.number))
            {
                return Some(RunCrumbTask {
                    kind: origin.kind.clone(),
                    number: origin.number,
                    repository: id.repository.clone(),
                });
            }
            return Some(RunCrumbTask {
                kind: id.kind.clone(),
                number: id.number,
                repository: id.repository.clone(),
            });
        }
    }

    for proj in state.ordered_projects() {
        let pid = proj.project_id();
        for lane in &proj.board.lanes {
            let folded_items = state
                .folded_lanes
                .get(&(pid.as_ref().to_owned(), lane.id().to_owned()))
                .map(|f| f.items.as_slice())
                .unwrap_or(&[]);
            if let Some(card) = lane
                .items()
                .iter()
                .chain(folded_items.iter())
                .find(|c| {
                    c.item_key == item_key || c.items.iter().any(|m| m.item_key == item_key)
                })
            {
                if let Some(origin) = card.origin_item() {
                    return Some(RunCrumbTask {
                        kind: origin.kind.clone(),
                        number: origin.number,
                        repository: card.repository.clone(),
                    });
                }
                return Some(RunCrumbTask {
                    kind: card.kind.clone(),
                    number: card.number,
                    repository: card.repository.clone(),
                });
            }
        }
    }

    let (repo_part, num_str) = item_key.rsplit_once('#')?;
    let number = num_str.parse::<u64>().ok()?;
    let is_pr = pull_request_url.is_some_and(|u| u.ends_with(&format!("/pull/{number}")));
    let repo = if repo_part.is_empty() {
        fallback_repo
    } else {
        repo_part
    };
    Some(RunCrumbTask {
        kind: if is_pr { "pr" } else { "issue" }.to_owned(),
        number,
        repository: repo.to_owned(),
    })
}

fn resolve_run_crumb_task(state: &AppState, run_id: &str) -> Option<RunCrumbTask> {
    if let Some(detail) = state
        .active_run
        .as_ref()
        .and_then(|rs| rs.detail.as_ref())
        .filter(|d| d.run.id == run_id)
    {
        return run_parts::resolve_run_task_heading(detail, state).map(|h| RunCrumbTask {
            kind: h.kind,
            number: h.number,
            repository: h.repository,
        });
    }

    if let Some(entry) = state.desk.running.iter().find(|r| r.run.id == run_id) {
        return resolve_item_key_crumb(
            state,
            &entry.run.item_key,
            &entry.run.repository,
            entry.run.pull_request_url.as_deref(),
        );
    }

    if let Some(entry) = state.desk.last_outcomes.iter().find(|o| o.run.id == run_id) {
        return resolve_item_key_crumb(
            state,
            &entry.run.item_key,
            &entry.run.repository,
            entry.run.pull_request_url.as_deref(),
        );
    }

    if let Some(stalled) = state
        .desk
        .not_moving
        .iter()
        .find(|s| s.run_id() == Some(run_id))
    {
        return resolve_item_key_crumb(
            state,
            &stalled.item.item_key,
            &stalled.repository,
            stalled
                .stall_run()
                .and_then(|r| r.pull_request_url.as_deref()),
        );
    }

    for proj in state.ordered_projects() {
        if let Some(run) = proj
            .runs
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .find(|r| r.id == run_id)
        {
            return resolve_item_key_crumb(
                state,
                &run.item_key,
                &run.repository,
                run.pull_request_url.as_deref(),
            );
        }
    }

    None
}

fn build_breadcrumbs(state: &AppState, theme: &UsineTheme) -> El {
    let mut lead = row()
        .key(format!("breadcrumbs-{:?}", state.route))
        .h(24.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .motion_intent(MotionIntent::CUT);

    let current_crumb: El = match &state.route {
        Route::Overview => text("Overview")
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink(),
        Route::Board { project } => {
            let proj = state.project_by_id(project);
            let label = proj
                .map(|p| p.display_name().to_owned())
                .unwrap_or_else(|| project.clone());
            let repo_mark = proj.map(|p| {
        repository_mark_with_pixels(
            &p.repository,
            16.0,
            state.owner_avatar_pixels(&p.repository),
            theme,
        )
    });
            row()
                .gap(6.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .children(repo_mark)
                .child(
                    text(label)
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text)
                        .truncate()
                        .shrink(),
                )
        }
        Route::Tasks { project } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme));
            text("Tasks")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::TaskDetail {
            project,
            repository,
            number,
        } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Tasks".to_owned(),
                    Route::Tasks {
                        project: project.clone(),
                    },
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            let label = resolve_task_crumb_label(state, repository, *number);
            text(label)
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::RunDetail { project, run_id } => {
            let resolved_task = resolve_run_crumb_task(state, run_id);
            let effective_project = project.clone().or_else(|| {
                resolved_task
                    .as_ref()
                    .and_then(|t| state.project_for_repository(&t.repository))
            });
            if let Some(pid) = &effective_project {
                lead = lead
                    .child(breadcrumb_project_link(pid, state, theme))
                    .child(breadcrumb_sep(theme));
            }
            if let Some(task) = resolved_task {
                let target_project = effective_project
                    .unwrap_or_else(|| repository_project_slug(&task.repository));
                let task_label = format_item_crumb_label(&task.kind, task.number);
                lead = lead
                    .child(
                        breadcrumb_link(
                            task_label,
                            Route::TaskDetail {
                                project: target_project,
                                repository: task.repository,
                                number: task.number,
                            },
                            theme,
                        )
                        .key("breadcrumb-run-task"),
                    )
                    .child(breadcrumb_sep(theme));
            }
            let short: String = run_id.chars().take(8).collect();
            let full = format!("Run {short}");
            let mono_span = Span::new(4, full.len()).mono().size(12.0);
            text(full)
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .spans([mono_span])
                .truncate()
                .shrink()
        }
        Route::Loops { project } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme));
            text("Loops")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::Conversations => text("Conversations")
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink(),
        Route::Setup => text("Setup")
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink(),
        Route::NewProject => text("New project")
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink(),
        Route::ProjectSettings { project } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme));
            text("Settings")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::ProjectRepository {
            project,
            repository,
        } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Settings".to_owned(),
                    Route::ProjectSettings {
                        project: project.clone(),
                    },
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            breadcrumb_repository_current(repository, state, theme)
        }
        Route::ProjectAccess { project } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme));
            text("Access")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::ProjectBinding { project, binding } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Access".to_owned(),
                    Route::ProjectAccess {
                        project: project.clone(),
                    },
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            text(binding.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::ProjectHistory { project } => {
            lead = lead
                .child(breadcrumb_project_link(project, state, theme))
                .child(breadcrumb_sep(theme));
            text("History")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::Agents => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("Agents")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::AgentDetail { agent } => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link("Agents".to_owned(), Route::Agents, theme))
                .child(breadcrumb_sep(theme));
            text(agent.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::Workers => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("Workers")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::WorkerDetail { worker } => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Workers".to_owned(),
                    Route::Workers,
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            text(worker.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::Plugins => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("Plugins")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::PluginDetail { name } => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Plugins".to_owned(),
                    Route::Plugins,
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            text(name.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::Members => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("Members")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::InstanceSettings => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("Settings")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::InstanceRepository { repository } => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Settings".to_owned(),
                    Route::InstanceSettings,
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            breadcrumb_repository_current(repository, state, theme)
        }
        Route::InstanceAccess => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("Access")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::InstanceBinding { binding } => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Access".to_owned(),
                    Route::InstanceAccess,
                    theme,
                ))
                .child(breadcrumb_sep(theme));
            text(binding.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::InstanceHistory => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme));
            text("History")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
        Route::Tokens => text("Tokens")
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink(),
    };

    lead.child(current_crumb)
}

fn breadcrumb_section_label(label: &str, theme: &UsineTheme) -> El {
    text(label.to_owned())
        .font(theme.kit.ty.ui)
        .color(theme.colors.subtext0)
        .truncate()
        .shrink()
}

fn breadcrumb_repository_current(repository: &str, state: &AppState, theme: &UsineTheme) -> El {
    let repo_mark = repository_mark_with_pixels(
        repository,
        16.0,
        state.owner_avatar_pixels(repository),
        theme,
    );
    row()
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .child(repo_mark)
        .child(
            text(repository.to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink(),
        )
}

fn build_sidebar(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let brand_style = TextStyle::new(14.0, 600.0).lh(20.0).tracking(-0.2);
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
                .gap(7.0)
                .center_y()
                .shrink_by(0.0)
                .child(usine_mark_el(18.0))
                .child(text("usine").font(brand_style).color(theme.colors.text)),
        )
        .children(state.server.member_login.as_ref().map(|login| {
            text(format!("@{login}"))
                .font(k.ty.small)
                .color(theme.colors.overlay0)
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

    let mut sb = Sidebar::new()
        .label("Navigation")
        .inset(4.0)
        .header_gap(4.0)
        .header_padding(2.0, 10.0)
        .row_gap(2.0)
        .header(brand_row)
        .header(overview_row);

    // Essential mode shows Conversations ONLY while supervisor is ready.
    if state.shows_conversations() {
        let unread_count = state
            .conversations
            .iter()
            .filter(|c| c.unread == Some(true))
            .count();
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
            section = section.row(proj_row.build(k).key(format!("nav-project-{pid}")));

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

    let target_label = state
        .server
        .remote_origin
        .clone()
        .unwrap_or_else(|| {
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
        theme.colors.overlay0
    };
    let mut sse_dot = el()
        .key("sidebar-sse-dot")
        .size(6.0, 6.0)
        .radius(3.0)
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
                .color(theme.colors.subtext0)
                .shrink_by(0.0),
        )
        .child(
            text(target_label)
                .font(k.ty.mono)
                .color(theme.colors.overlay0)
                .truncate()
                .shrink()
                .min_w(0.0),
        );

    if !state.in_setup() && state.shows_view(OperatorView::Tokens) {
        let tokens_sel = state.route == Route::Tokens;
        let mut tokens_row = SidebarRow::new("Tokens")
            .icon(&icons::KEY)
            .height(28.0)
            .selected(tokens_sel)
            .on_select(|s: &mut AppState, tx| s.request_navigate_tx(Route::Tokens, tx));
        if tokens_sel {
            tokens_row = tokens_row.title_style(k.ty.ui_medium);
        }
        sb = sb.footer(tokens_row.build(k).key("nav-tokens"));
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

    let connections_row = SidebarRow::new("Connections…")
        .icon(&icons::SERVER)
        .height(28.0)
        .on_select(|s: &mut AppState, _| {
            s.updates_modal_open = false;
            s.add_remote_error = None;
            s.connections_modal_open = true;
        })
        .build(k)
        .key("sidebar-connections-btn");
    sb = sb.footer(connections_row);
    sb = sb.footer(updates::sidebar_updates_row(state, theme));

    sb.build(k)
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
        section = section.row(settings_row.build(k).key(format!("nav-project-settings-{pid}")));
    }

    section
}

fn page_not_shown_view(state: &AppState, view: OperatorView, theme: &UsineTheme) -> El {
    let description = if view == OperatorView::Conversations && !state.is_supervisor_ready() {
        "Conversations are not shown in essential mode until the supervisor is ready."
    } else {
        "This instance is running in essential mode, so this page is hidden. Edit instance settings and set web_pages to all to show every view."
    };

    col()
        .key("page-not-shown")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(32.0)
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
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| s.request_navigate_tx(Route::Overview, tx))
                        .build(&theme.kit)
                        .key("page-not-shown-overview-btn"),
                ),
                theme,
            )),
        )
}

fn access_restricted_view(theme: &UsineTheme) -> El {
    col()
        .key("access-restricted")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(32.0)
        .center()
        .child(
            col().w_full().max_w(520.0).child(empty_state(
                &icons::SHIELD,
                "Access restricted",
                "Your current account does not have permission to open this page.",
                Some(
                    Button::new("Back to Overview")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| s.request_navigate_tx(Route::Overview, tx))
                        .build(&theme.kit)
                        .key("access-restricted-overview-btn"),
                ),
                theme,
            )),
        )
}

fn mount_entity_leave_guard_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(pending) = state.entity_editor.leave_guard.clone() else {
        return;
    };

    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Stay")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.entity_editor.leave_guard = None)
                .build(&theme.kit)
                .key("entity-leave-guard-stay-btn"),
        )
        .child(
            Button::new("Discard & leave")
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    s.entity_editor.dirty = false;
                    s.entity_editor.leave_guard = None;
                    match pending.clone() {
                        PendingEditorLeave::Route(route) => s.navigate(route),
                        PendingEditorLeave::ConnectionSwitch(switch) => {
                            s.execute_connection_switch(switch);
                        }
                    }
                })
                .build(&theme.kit)
                .key("entity-leave-guard-discard-btn"),
        );

    Dialog::new("entity-leave-guard-dialog", "Unsaved changes")
        .open(true)
        .width(420.0)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.entity_editor.leave_guard = None)
        .child(
            text("You have unsaved configuration changes. Leaving this page will discard them.")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap(),
        )
        .footer(footer)
        .build(&theme.kit, overlays);
}

fn mount_operation_confirm_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(pending) = state.pending_operation_confirm.clone() else {
        return;
    };
    let title = if pending.label.trim().is_empty() {
        "Confirm operation".to_owned()
    } else {
        pending.label.clone()
    };
    let confirm_label = if pending.label.trim().is_empty() {
        "Confirm".to_owned()
    } else {
        "Run operation".to_owned()
    };

    let code_pill = |val: String| {
        row()
            .px(6.0)
            .py(2.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface0)
            .border(1.0, theme.colors.border_subtle)
            .shrink()
            .min_w(0.0)
            .max_w(340.0)
            .child(
                text(val)
                    .font(theme.mono_sm())
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            )
    };
    let mut prompt_line = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Run operation")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        )
        .child(code_pill(pending.operation.clone()));
    if let Some(repo) = &pending.repository {
        prompt_line = prompt_line
            .child(
                text("on")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            )
            .child(code_pill(repo.clone()));
    }
    prompt_line = prompt_line.child(
        text("?")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
    );

    let footer = row()
        .gap(8.0)
        .flex_wrap()
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.pending_operation_confirm = None)
                .build(&theme.kit)
                .key("operation-confirm-cancel-btn"),
        )
        .child(
            Button::new(confirm_label)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    s.pending_operation_confirm = None;
                    s.send(AppCommand::CallOperation {
                        operation: pending.operation.clone(),
                        parameters: pending.parameters.clone(),
                        repository: pending.repository.clone(),
                        label: pending.label.clone(),
                    });
                })
                .build(&theme.kit)
                .key("operation-confirm-submit-btn"),
        );

    Dialog::new("operation-confirm-dialog", title)
        .open(true)
        .width(420.0)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.pending_operation_confirm = None)
        .child(prompt_line)
        .footer(footer)
        .build(&theme.kit, overlays);
}

fn mount_sign_out_dialog(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.sign_out_confirm_open {
        return;
    }

    let is_remote = state.server.remote_origin.is_some();
    let busy = state.signing_out;

    let mut cancel_btn = Button::new("Cancel")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .disabled(busy);
    if !busy {
        cancel_btn = cancel_btn.on_press(|s: &mut AppState| s.sign_out_confirm_open = false);
    }

    let mut footer = row()
        .gap(8.0)
        .flex_wrap()
        .justify_end()
        .child(cancel_btn.build(&theme.kit).key("sign-out-cancel-btn"));

    if is_remote {
        let mut disconnect_btn = Button::new("Disconnect")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Regular)
            .disabled(busy);
        if !busy {
            disconnect_btn = disconnect_btn.on_press(|s: &mut AppState| {
                s.signing_out = true;
                s.send(AppCommand::SignOut {
                    revoke_remote: false,
                });
            });
        }
        footer = footer.child(disconnect_btn.build(&theme.kit).key("sign-out-local-btn"));
    }

    let confirm_label = if is_remote {
        "Sign out & revoke"
    } else {
        "Sign out"
    };
    let mut confirm_btn = Button::new(confirm_label)
        .variant(ButtonVariant::Danger)
        .control_size(ControlSize::Regular)
        .disabled(busy);
    if !busy {
        confirm_btn = confirm_btn.on_press(|s: &mut AppState| {
            s.signing_out = true;
            s.send(AppCommand::SignOut {
                revoke_remote: true,
            });
        });
    }
    footer = footer.child(confirm_btn.build(&theme.kit).key("sign-out-confirm-btn"));

    let (title, body) = if is_remote {
        (
            "Sign out of remote instance?",
            "Signing out on the server revokes this device's access token right away. Disconnecting locally leaves the token active on the server and closes this session.",
        )
    } else {
        (
            "Sign out?",
            "Sign out of the current session on this usine instance.",
        )
    };

    let mut dialog = Dialog::new("sign-out-confirm-dialog", title)
        .open(true)
        .width(480.0)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| {
            if !s.signing_out {
                s.sign_out_confirm_open = false;
            }
        })
        .child(
            text(body)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    if is_remote && let Some(tok) = &state.current_device_token {
        dialog = dialog.child(connections::device_token_metadata_row(tok, state, theme));
    }
    dialog.footer(footer).build(&theme.kit, overlays);
}

fn overview_summary_badges(state: &AppState, theme: &UsineTheme) -> El {
    let running = state.running_total();
    let needs = state.needs_you_total();
    let mut box_row = row().gap(6.0).center_y().child(
        text(running.to_string())
            .font(theme.tabular_sm())
            .color(if running > 0 {
                theme.colors.run_active
            } else {
                theme.colors.overlay0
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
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
            s.apply_backend_event(
                BackendEvent::OperationResult {
                    operation: "github.reset_cursor".to_owned(),
                    label: "Reset source cursor".to_owned(),
                    result: Err("upstream timeout".to_owned()),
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
        assert!(
            rt.state.toast_stack.entries().iter().any(|t| {
                t.options.is_error
                    && t.options.title == "Reset source cursor failed: upstream timeout"
            })
        );
    }
}
