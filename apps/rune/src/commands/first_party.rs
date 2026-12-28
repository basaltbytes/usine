//! The commands that the app registers when it starts.

use rune::{Chord, ChordKey, ChordMod, Tx};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::Flag;
use usine_rune_core::version_gate::UpdateChannel;

use super::{
    Command, CommandId, CommandScope, KeyContext, PageTarget, Section, Target, diff, ids, links,
    pages, tabs,
};
use crate::menu_bar::PLACE;
use crate::state::{AppState, ConversationFilter, ScopeFilter};
use crate::ui::components::open_external_url;
use crate::ui::conversations::menu::{FILTER_LABEL, scope_filters};
use crate::ui::{app_settings, connections, loops, notification_tray, palette, shell, updates};

const fn key(c: char) -> Chord {
    Chord::new(ChordKey::Char(c))
}

pub(super) const fn primary(c: char) -> Chord {
    key(c).with(ChordMod::Primary)
}

pub(super) fn commands() -> Vec<Command> {
    let mut commands = pages::commands();
    commands.extend(actions());
    commands.extend(super::desktop_plugins::commands());
    commands.extend(row_commands());
    commands.extend(super::computers::commands());
    commands.extend(loop_commands());
    commands.extend(page_commands());
    commands.extend(diff::commands());
    let link = links::copies(&commands);
    let tabs = tabs::commands(&commands);
    commands.push(link);
    commands.extend(tabs);
    commands
}

fn actions() -> Vec<Command> {
    let mut sidebar = Command::new(ids::SIDEBAR_TOGGLE, "Toggle sidebar", |s, _| {
        s.close_menus();
        s.toggle_sidebar();
    })
    .open_to_plugins()
    .chord(primary('b').with(ChordMod::Shift))
    .when(|_, _| true);
    if cfg!(target_os = "macos") {
        // AppKit's own shortcut for the same.
        sidebar = sidebar.chord(primary('s').with(ChordMod::Ctrl));
    }
    vec![
        Command::new(ids::CONVERSATION_NEW, "New conversation", |s, tx| {
            s.open_page(CommandScope(()), s.new_conversation(), tx);
        })
        .opens_page()
        .chord(primary('n'))
        .available(starts_conversations)
        .when(no_surface_over_page),
        Command::new(ids::VIEW_REFRESH, "Refresh all", |s, _| {
            s.send(AppCommand::RefreshAll);
        })
        .open_to_plugins()
        .chord(primary('r'))
        .available(AppState::can_read_overview),
        sidebar,
        Command::new(ids::INSPECTOR_TOGGLE, "", |s, _| s.inspector.toggle())
            .titled(|s| shell::inspector::toggle_label(s).into())
            .open_to_plugins()
            .section(Section::Page)
            .chord(primary('i').with(ChordMod::Alt))
            .available(|s| shell::inspector::has_inspector(&s.route))
            .when(|_, _| true),
        Command::new(ids::CONFIG_RELOAD, "Reload config.json", |s, _| {
            s.send(AppCommand::ReloadConfig);
        }),
        Command::new(ids::CONNECTIONS_OPEN, "Connections…", |s, _| {
            connections::open_connections_modal(s);
        })
        .unlisted(),
        Command::new(ids::SETTINGS_OPEN, "Settings…", |s, _| {
            app_settings::open(s);
        })
        .subtitle("This app")
        .chord(primary(','))
        .available(app_settings::has_rows)
        .when(no_surface_over_page),
        Command::new(ids::APP_BADGE_TOGGLE, "", |s, _| s.toggle_app_badge())
            .titled(|s| {
                let title = if s.app_badge_on() {
                    "Hide app badge"
                } else {
                    "Show app badge"
                };
                title.into()
            })
            .available(AppState::supports_app_badge),
        Command::new(ids::MENU_BAR_TOGGLE, "", |s, _| s.toggle_menu_bar()).titled(|s| {
            if s.menu_bar_on() {
                format!("Hide from {PLACE}").into()
            } else {
                format!("Show in {PLACE}").into()
            }
        }),
        Command::new(ids::LOGIN_ITEM_TOGGLE, "", |s, _| s.toggle_login_item())
            .titled(|s| {
                let title = if s.opens_at_login() {
                    "Don't open at login"
                } else {
                    "Open at login"
                };
                title.into()
            })
            .available(AppState::can_open_at_login),
        Command::new(ids::WINDOW_SHOW, "", |s, _| s.show_window(None))
            .unlisted()
            .when(|_, _| true),
        Command::on_target(ids::NEED_OPEN, AppState::open_need).when(no_surface_over_page),
        Command::new(ids::APP_QUIT, "Quit usine", AppState::quit)
            .chord(primary('q'))
            .when(|_, _| true),
        Command::new(ids::APP_KEEP_RUNNING, "Keep usine running", |s, _| s.stay())
            .available(AppState::asks_to_quit)
            .when(|_, _| true),
        Command::on_target(ids::THEME_SELECT, |s, id, tx| s.choose_theme(id, tx))
            .subtitle("Theme")
            .targets(|s| {
                let themes = s.themes.iter();
                themes
                    .map(|theme| Target {
                        id: theme.id().to_owned(),
                        title: theme.name().to_owned(),
                    })
                    .collect()
            }),
        Command::on_target(ids::EXPERIMENTAL_TOGGLE, |s, name, _| {
            let flag = Flag::named(name);
            if let Some(flag) = flag {
                s.toggle_experimental(flag);
            }
            flag.is_some()
        })
        .target_form(|name| Flag::named(name).is_some())
        .unlisted(),
        Command::new(ids::UPDATES_OPEN, "Updates…", |s, _| {
            updates::open_updates_modal(s);
        })
        .when(no_surface_over_page),
        Command::new(ids::UPDATE_CHANNEL_TOGGLE, "", |s, _| {
            updates::toggle_channel(s);
        })
        .titled(|s| {
            let title = match s.updater.active_channel {
                UpdateChannel::Stable => updates::PRE_RELEASE_LABEL,
                UpdateChannel::Next => "Stop getting pre-release versions",
            };
            title.into()
        })
        .available(|s| s.updater.supports_channel_switch()),
        Command::new(ids::ACCOUNT_SIGN_OUT, "Sign out", |s, _| {
            s.sidebar_ui.account_menu_open = false;
            s.app_settings_open = false;
            s.sign_out_confirm_open = true;
        })
        .available(shell::can_sign_out)
        .when(no_surface_over_page),
        Command::new(ids::SUPERVISOR_TOGGLE, "Ask the supervisor", |s, _| {
            s.toggle_conversation_panel();
        })
        .available(|s| shows_toolbar(s) && s.shows_conversations())
        .when(no_surface_over_page),
        Command::new(ids::TRAY_TOGGLE, "Needs attention", |s, _| {
            notification_tray::toggle(s);
        })
        .available(shows_toolbar)
        .when(no_surface_over_page),
        Command::new(ids::BROWSER_OPEN, "Open in browser", |s, tx| {
            if let Some(url) = s.server.url.clone() {
                open_external_url(s, &url, tx);
            }
        })
        .available(|s| shows_toolbar(s) && s.server.url.is_some()),
        Command::new(ids::PALETTE_OPEN, "Search", |s, _| palette::toggle(s))
            .open_to_plugins()
            .unlisted()
            .chord(primary('k'))
            .available(shows_toolbar)
            .when(|s, keys| s.palette_open || !keys.held_by(shell::dialog_blocks_palette(s))),
    ]
}

/// Whether the window shows the toolbar with its controls. Only then does it draw the palette.
pub(super) fn shows_toolbar(state: &AppState) -> bool {
    shell::shows_shell(state) && state.can_read_overview()
}

pub(super) fn starts_conversations(state: &AppState) -> bool {
    state.can_read_overview() && state.shows_conversations() && state.can_start_conversation()
}

/// Whether a key can open another page. It would close a dialog or form without asking. A press
/// on a control beside the form is deliberate, so commands stay available to it.
pub(crate) fn no_surface_over_page(state: &AppState, keys: &KeyContext<'_>) -> bool {
    !keys.held_by(state.palette_open && shows_toolbar(state) || shell::dialog_open(state))
}

/// Commands on one row of a list, or on the lists themselves.
fn row_commands() -> Vec<Command> {
    vec![
        Command::new(ids::CONVERSATION_REFRESH, "Retry", |s, _| {
            s.conversation_ui.inbox_error = None;
            s.conversation_ui.inbox_loading = true;
            s.send(AppCommand::RefreshConversations);
        })
        .unlisted()
        .available(AppState::shows_conversations),
        Command::new(ids::CONVERSATION_SHOW_MORE, "Show more", |s, _| {
            s.show_more_sidebar_conversations();
        })
        .unlisted()
        .available(AppState::shows_conversations),
        archives(ids::CONVERSATION_ARCHIVE, "Archive", true),
        archives(ids::CONVERSATION_UNARCHIVE, "Unarchive", false),
        Command::on_target(ids::CONVERSATION_COPY_LINK, |s, conversation, tx| {
            if let Some(link) = s.conversation_link(conversation) {
                tx.copy(link);
                s.push_toast_tx("Link copied", false, tx);
            }
        })
        .default_target(AppState::commanded_conversation_listed)
        .titled(|_| "Copy link".into())
        .section(Section::Page)
        .available(|s| s.shows_conversations() && s.web_url().is_some()),
        Command::new(ids::CONVERSATION_CLEAR_FILTERS, "Clear filters", |s, _| {
            s.clear_conversation_filters();
        })
        .subtitle(FILTER_LABEL)
        .available(|s| s.shows_conversations() && s.conversation_ui.filter.is_on()),
        Command::on_target(ids::CONVERSATION_TOGGLE_FILTER, |s, filter, _| {
            s.toggle_conversation_filter(filter)
        })
        .subtitle(FILTER_LABEL)
        .available(AppState::shows_conversations)
        .target_form(|target| {
            [ConversationFilter::UNREAD, ConversationFilter::ARCHIVED].contains(&target)
        })
        .targets(|_| {
            vec![
                Target {
                    id: ConversationFilter::UNREAD.to_owned(),
                    title: "Unread".to_owned(),
                },
                Target {
                    id: ConversationFilter::ARCHIVED.to_owned(),
                    title: "Archived".to_owned(),
                },
            ]
        }),
        Command::on_target(ids::CONVERSATION_FILTER_PROJECT, |s, scope, _| {
            s.filter_conversations_by(ScopeFilter::from_target(scope));
        })
        .subtitle(FILTER_LABEL)
        .available(AppState::shows_conversations)
        .targets(|s| {
            let scopes = scope_filters(s).into_iter();
            scopes
                .map(|(scope, title)| Target {
                    id: scope.target().into_owned(),
                    title,
                })
                .collect()
        }),
        folds_group(Folding::Fold),
        folds_group(Folding::Unfold),
    ]
}

#[derive(Clone, Copy)]
enum Folding {
    Fold,
    Unfold,
}

/// Folds or unfolds a group of the sidebar. `config.json` keeps the target, so it has to name one
/// that the sidebar has.
fn folds_group(folding: Folding) -> Command {
    let (id, open) = match folding {
        Folding::Fold => (ids::SIDEBAR_FOLD, false),
        Folding::Unfold => (ids::SIDEBAR_UNFOLD, true),
    };
    Command::on_target(id, move |s, key, _| {
        let has = shell::sidebar::has_group(s, key);
        if has {
            s.set_sidebar_open(key, open);
        }
        has
    })
    .open_to_plugins()
}

/// Archives the conversation it names, or returns it to the lists. Without a target, it acts on
/// the open one, also from the palette, which closes the panel.
fn archives(id: CommandId, title: &'static str, archived: bool) -> Command {
    Command::on_target(id, move |s, conversation, _| {
        s.set_conversation_archived(conversation, archived);
    })
    .default_target(move |s| s.commanded_conversation_with_archive(!archived))
    .titled(move |_| title.into())
    .section(Section::Page)
    .available(AppState::shows_conversations)
}

fn loop_commands() -> Vec<Command> {
    let flow = |id, title, run: fn(&mut AppState)| {
        let run = move |s: &mut AppState, tx: &mut Tx| {
            run(s);
            // The camera moves without a render, but the palette needs one to close.
            if !s.palette_open {
                tx.live_only();
            }
        };
        Command::new(id, title, run)
            .section(Section::Page)
            .available(loops::shows_flow)
            .when(|s, keys| {
                !keys.held_by(s.palette_open) && !keys.text_focused() && !loops::covers_flow(s)
            })
    };
    vec![
        Command::new(ids::FLOW_SAVE, "Save the Flow", |s, _| {
            loops::save_flow_changes(s);
        })
        .section(Section::Page)
        .chord(primary('s'))
        .available(loops::can_save)
        .when(|s, keys| !keys.held_by(s.palette_open) && !loops::shows_source(s)),
        flow(ids::FLOW_ZOOM_IN, "Zoom in", |s| s.loops_ui.zoom_in())
            .repeats()
            .chord(key('+'))
            .chord(key('='))
            .chord(primary('+'))
            .chord(primary('=')),
        flow(ids::FLOW_ZOOM_OUT, "Zoom out", |s| s.loops_ui.zoom_out())
            .repeats()
            .chord(key('-'))
            .chord(key('_'))
            .chord(primary('-')),
        flow(
            ids::FLOW_FIT,
            "Fit the flow in view",
            loops::fit_active_project,
        )
        .chord(key('0'))
        .chord(primary('0')),
    ]
}

/// Commands of controls that only their page can build. The page names what they act on.
fn page_commands() -> Vec<Command> {
    use PageTarget::{None, Optional, Required};
    let save = Command::on_page(ids::EDITOR_SAVE, None)
        .chord(Chord::new(ChordKey::Enter).with(ChordMod::Primary));
    let others = [
        (ids::EDITOR_EDIT, None),
        (ids::EDITOR_DELETE, None),
        (ids::TASK_MERGE, Optional),
        (ids::TASK_MOVE, Required),
        (ids::RUN_APPROVE, None),
        (ids::RUN_RETRY, None),
        (ids::RUN_RETRY_WITH_CURRENT_AGENT, None),
        (ids::RUN_EDIT_AND_RETRY, None),
        (ids::RUN_AGAIN, None),
        (ids::RUN_EDIT_AND_RUN_AGAIN, None),
        (ids::RUN_RESOLVE, None),
        (ids::RUN_CANCEL, None),
        (ids::RUN_APPLY_CI_LABELS, None),
        (ids::RUN_PICK_OUTCOME, Required),
        (ids::SESSION_SEND, None),
        (ids::SESSION_PAUSE, None),
        (ids::SESSION_RELEASE, None),
        (ids::NEED_CANCEL, Optional),
        (ids::NEED_RESET_BUDGET, Optional),
        (ids::NEED_DISMISS, Optional),
        (ids::NEED_UNDO_DISMISS, Optional),
        (ids::NEED_RETRY, Optional),
        (ids::NEED_PICK_OUTCOME, Required),
        (ids::NEED_APPLY_CI_LABELS, Optional),
        // It deletes work, so a key has to name the entry.
        (ids::NEED_DISCARD_LEFTOVERS, Required),
        (ids::NEED_OPERATE, Required),
        (ids::LANE_FOLD, Required),
        (ids::LANE_UNFOLD, Required),
        (ids::LOOP_PAUSE, Required),
        (ids::LOOP_RESUME, Required),
        (ids::WORKER_PREFLIGHT, Optional),
        (ids::PLUGIN_PREFLIGHT, Optional),
        (ids::PROVIDER_CONNECT, Required),
        (ids::PROVIDER_DISCONNECT, Required),
        (ids::REPOSITORY_NEW, None),
        (ids::MEMBER_NEW, None),
        (ids::UPGRADE_CHECK, None),
        (ids::UPGRADE_START, Required),
    ];
    let others = others
        .into_iter()
        .map(|(id, target)| Command::on_page(id, target));
    let approve =
        Command::on_page(ids::NEED_APPROVE, Optional).off_page(|s, entry, _| s.approve_need(entry));
    [save, approve].into_iter().chain(others).collect()
}
