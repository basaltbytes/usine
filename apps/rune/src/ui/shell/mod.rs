//! Top-level application shell: themed `SplitView`, `Sidebar`, `Toolbar`,
//! and global keyboard shortcuts.

mod access;
mod breadcrumbs;
mod dialogs;
pub(crate) mod inspector;
pub(crate) mod sidebar;
mod sidebar_toggle;
pub(crate) mod status_bar;

pub(crate) use sidebar::{can_sign_out, lists_tokens};
pub(crate) use status_bar::HEIGHT as STATUS_BAR_HEIGHT;

use std::time::Duration;

use crate::ui::components::Callout;
use rune::{
    Align, Cursor, Curve, Cx, Easing, El, Key, KeyEvent, Side, Spring, Tx, col, el, icon, row, text,
};
use rune_kit::shell::{PaneMotion, SidebarPeek, SplitView, Toolbar};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, root};
use usine_rune_core::commands::{AppCommand, ServerPhase};

use crate::commands::{Press, dispatch, ids, page};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::{
    app_settings, board, boot,
    components::{keycaps, mount_toasts, tooltip_look, with_shortcut_help},
    connections, conversations, first_launch, loops, notification_tray, overview, overview_needs,
    palette, run, settings, setup, task_detail, tasks, updates,
};

/// Main Rune view entry point for `usine-rune`.
pub fn view(state: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.keyboard_focus_only();
    cx.help_look(tooltip_look(&state.theme));
    state.live_clocks.begin_frame();
    state.commands.set_page(Vec::new());
    let mut overlays = Vec::new();
    let mut body = page::with_covers(state, cx, |cx| shell_body(state, cx, &mut overlays));
    let bar_height = if shows_shell(state) {
        STATUS_BAR_HEIGHT
    } else {
        if let Some(notice) = config_notice(state) {
            body = col()
                .w_full()
                .h_full()
                .fill(state.theme.colors.sunken)
                .child(el().w_full().h(36.0).window_drag())
                .child(notice)
                .child(body.grow(1.0).shrink().min_h(0.0));
        }
        0.0
    };
    mount_toasts(state, cx.window_size().0, bar_height + 20.0, &mut overlays);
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
pub(crate) fn shows_shell(state: &AppState) -> bool {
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
            access::no_project_access(state, theme)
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

    let main_body = page::collect(state, cx, |cx| main_content(state, theme, cx, overlays));
    let toolbar = build_toolbar(state, theme);

    // What floats stacks in this order, whatever opened it:
    // 1. page popovers -> ConversationPanel -> RunDrawer and its popovers -> Board card menu and
    //    DraggedCard -> NotificationTray -> CommandPalette -> account menu -> conversation menu -> toasts, as mounted;
    // 2. the sidebar while it floats over the page;
    // 3. modal dialogs of a page, the drawer, or the shell, which `Dialog::mount` raises. While one
    //    is open, the toasts lie between the scrim and the panel of the top one, beside the panel.
    conversations::mount_overlay(state, theme, overlays);
    if state.run_drawer.is_some() {
        page::collect_drawer(state, cx, |_| {
            run::drawer::mount_overlay(state, theme, overlays);
        });
    }
    if let Route::Board { project } = &state.route {
        board::mount_overlays(state, project, theme, overlays);
    }
    notification_tray::mount_overlay(state, theme, overlays);
    if state.palette_open {
        overlays.push(palette::overlay(state, theme));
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
    app_settings::mount(state, theme, overlays);
    sidebar::mount_account_menu(state, theme, overlays);
    conversations::menu::mount_menu(state, theme, overlays);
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
    let inset = cx.titlebar_inset();
    let padding = 8.0;
    let motion = PaneMotion::new()
        .spring(Spring::new(0.28, 0.0))
        .scale_with_width(480.0, 0.14, 0.28)
        .fade_tail(0.14);
    let split = SplitView::new(main_body)
        .sidebar(&state.sidebar, |s: &mut AppState| &mut s.sidebar, sb)
        .toolbar(toolbar)
        .titlebar_inset(inset)
        .flat_main(true)
        .toolbar_in_panel()
        .sidebar_padding(padding, padding)
        .sidebar_toggle(sidebar_toggle::space())
        .hide_sidebar_toggle()
        .pane_motion(motion)
        .sidebar_peek(
            SidebarPeek::new()
                .edge(16.0, Duration::from_millis(40))
                .toggle_delay(Duration::from_millis(80))
                .hold(15.0, Duration::from_millis(100))
                .spring(Spring::new(0.18, 0.0)),
        )
        .reduced_motion(cx.is_reduced_motion())
        .build(&theme.kit)
        .child(sidebar_toggle::button(state, inset, padding, motion));
    if !unread_indicator {
        return split;
    }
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

/// Closes the menus, the palette, the tray, and the other dialogs of the shell, before one of its
/// dialogs opens.
pub(crate) fn make_room_for_dialog(state: &mut AppState) {
    state.close_menus();
    state.connections_modal_open = false;
    state.add_remote_error = None;
    state.renaming_connection_id = None;
    state.updates_modal_open = false;
    state.app_settings_open = false;
    state.palette_open = false;
    state.notification_tray_open = false;
    state.tray_confirm_cancel = None;
    state.sign_out_confirm_open = false;
}

/// Returns whether a dialog covers the page, or a popover on it holds a form. Leaving the page
/// would close either without asking.
pub(crate) fn dialog_open(state: &AppState) -> bool {
    state.connections_modal_open
        || state.updates_modal_open
        || app_settings::is_open(state)
        || state.sign_out_confirm_open
        || dialog_blocks_palette(state)
}

/// Returns whether one of the dialogs and forms that the palette does not replace is open.
pub(crate) fn dialog_blocks_palette(state: &AppState) -> bool {
    state.entity_editor.leave_guard.is_some()
        || state.loops_ui.leave_guard.is_some()
        || state.pending_operation_confirm.is_some()
        || state.need_details_id.is_some()
        || board::dialog_open(state)
        || loops::form_open(state)
        || state
            .active_task
            .as_ref()
            .is_some_and(|task| task.confirm_merge_pr.is_some())
}

fn dismiss_shell_dialog(state: &mut AppState) -> bool {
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
    if state.app_settings_open {
        state.app_settings_open = false;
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

/// Window-wide key handler: shortcuts, then the keys of what is on screen, then plain keys, which
/// a list or a canvas can hold back.
pub fn on_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    dispatch(state, ev, tx, Press::Shortcut)
        || handle_view_key(state, ev, tx)
        || dispatch(state, ev, tx, Press::Plain)
}

/// Escape closes the topmost surface. Lists and the Flow canvas take their own keys.
fn handle_view_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if !state.can_read_overview() {
        return ev.key == Key::Escape && dismiss_shell_dialog(state);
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
        access::page_not_shown_view(state, op_view, theme)
    } else if !state.can_access_route(&state.route) {
        access::access_restricted_view(theme)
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
                            state.run_command(ids::NAV_SETUP, tx);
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

/// Stays for as long as the app can't save to `config.json`.
fn config_notice(state: &AppState) -> Option<El> {
    let error = state.config_error.as_ref()?;
    // The start screens have no palette to run the command from.
    let reload = Button::new("Reload")
        .control_size(ControlSize::Small)
        .on_press(|state: &mut AppState| state.send(AppCommand::ReloadConfig))
        .build(&state.theme.kit)
        .key("config-notice-reload");
    Some(
        col().w_full().px(24.0).pt(12.0).child(
            Callout::danger()
                .role("alert")
                .description(format!("Changes aren't saved because {error}."))
                .trailing(reload)
                .build(&state.theme.kit)
                .key("config-notice"),
        ),
    )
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

    if let Some(notice) = config_notice(state) {
        container = container.child(notice);
    }
    if let Some(banner) = connections::version_compatibility_banner(state, theme) {
        container = container.child(banner);
    }

    container
}

fn build_toolbar(state: &AppState, theme: &UsineTheme) -> Toolbar {
    let lead = breadcrumbs::build_breadcrumbs(state, theme);

    let mut palette_btn = Button::new("Search")
        .icon(&icons::SEARCH)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .on_press_tx(|s: &mut AppState, tx| {
            s.run_command(ids::PALETTE_OPEN, tx);
        });
    let chord = state.commands.chord(ids::PALETTE_OPEN);
    if let Some(chord) = chord {
        palette_btn = palette_btn.trailing(keycaps(chord, theme));
    }
    let mut palette_btn = palette_btn.build(&theme.kit).key("toolbar-palette");
    if let Some(chord) = chord {
        palette_btn = palette_btn.shortcut_hint(chord.label());
    }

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
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::SUPERVISOR_TOGGLE, tx);
            })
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
        tb = tb.trailing(with_shortcut_help(
            conv_btn,
            state.commands.chord(ids::SUPERVISOR_TOGGLE),
        ));
    }

    tb = tb.trailing(notification_tray::bell_button(state, theme));

    let refresh_btn = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label("Refresh")
        .help("Refresh factory state")
        .on_press_tx(|s: &mut AppState, tx| {
            s.run_command(ids::VIEW_REFRESH, tx);
        })
        .build(&theme.kit)
        .key("toolbar-refresh");
    tb = tb.trailing(with_shortcut_help(
        refresh_btn,
        state.commands.chord(ids::VIEW_REFRESH),
    ));

    if state.server.url.is_some() {
        let open_browser = IconButton::new(&icons::EXTERNAL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .label("Open in browser")
            .help("Open web interface in browser")
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::BROWSER_OPEN, tx);
            })
            .build(&theme.kit)
            .key("toolbar-open-browser");
        tb = tb.trailing(with_shortcut_help(
            open_browser,
            state.commands.chord(ids::BROWSER_OPEN),
        ));
    }

    tb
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
