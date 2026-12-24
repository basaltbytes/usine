//! The commands that the app registers when it starts.

use rune::{Chord, ChordKey, ChordMod, Tx};
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use super::{Command, CommandCall, CommandId, PageTarget, Section, Target, ids};
use crate::state::{AppState, ConversationFilter, Route, ScopeFilter};
use crate::ui::components::open_external_url;
use crate::ui::conversations::menu::{FILTER_LABEL, scope_filters};
use crate::ui::{
    app_settings, connections, loops, notification_tray, palette, settings, shell, updates,
};

const fn key(c: char) -> Chord {
    Chord::new(ChordKey::Char(c))
}

const fn primary(c: char) -> Chord {
    key(c).with(ChordMod::Primary)
}

pub(super) fn commands() -> Vec<Command> {
    let mut commands = destinations();
    commands.extend(actions());
    commands.extend(row_commands());
    commands.extend(loop_commands());
    commands.extend(page_commands());
    commands
}

fn actions() -> Vec<Command> {
    let mut sidebar = Command::new(ids::SIDEBAR_TOGGLE, "Toggle sidebar", |s, _| {
        s.close_menus();
        s.toggle_sidebar();
    })
    .chord(primary('b').with(ChordMod::Shift))
    .when(|_, _| true);
    if cfg!(target_os = "macos") {
        // AppKit's own shortcut for the same.
        sidebar = sidebar.chord(primary('s').with(ChordMod::Ctrl));
    }
    vec![
        Command::new(ids::CONVERSATION_NEW, "New conversation", |s, tx| {
            s.compose_conversation(tx);
        })
        .chord(primary('n'))
        .available(starts_conversations)
        .when(no_surface_over_page),
        Command::new(ids::VIEW_REFRESH, "Refresh all", |s, _| {
            s.send(AppCommand::RefreshAll);
        })
        .chord(primary('r'))
        .available(AppState::can_read_overview),
        sidebar,
        Command::new(ids::INSPECTOR_TOGGLE, "", |s, _| s.inspector.toggle())
            .titled(|s| shell::inspector::toggle_label(s).into())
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
        Command::new(ids::UPDATES_OPEN, "Updates…", |s, _| {
            updates::open_updates_modal(s);
        })
        .when(no_surface_over_page),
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
            .unlisted()
            .chord(primary('k'))
            .available(AppState::can_read_overview)
            .when(|s, _| s.palette_open || !shell::dialog_blocks_palette(s)),
    ]
}

/// Whether the window shows the toolbar with its controls.
fn shows_toolbar(state: &AppState) -> bool {
    shell::shows_shell(state) && state.can_read_overview()
}

fn starts_conversations(state: &AppState) -> bool {
    state.can_read_overview() && state.shows_conversations() && state.can_start_conversation()
}

/// Whether a key can open another page. It would close a dialog or form without asking. A press
/// on a control beside the form is deliberate, so commands stay available to it.
fn no_surface_over_page(state: &AppState, _tx: &Tx) -> bool {
    !state.palette_open && !shell::dialog_open(state)
}

fn destination(
    id: CommandId,
    title: &'static str,
    subtitle: &'static str,
    route: Route,
    shows: fn(&AppState) -> bool,
) -> Command {
    Command::new(id, title, move |s, tx| {
        s.request_navigate_tx(route.clone(), tx);
    })
    .subtitle(subtitle)
    .section(Section::Destinations)
    .available(move |s| s.can_read_overview() && shows(s))
    .when(no_surface_over_page)
}

fn project_page(
    id: CommandId,
    title: &'static str,
    subtitle: &'static str,
    route: fn(String) -> Route,
    shows: fn(&AppState, &str) -> bool,
) -> Command {
    Command::on_target(id, move |s, project, tx| {
        s.request_navigate_tx(route(project.to_owned()), tx);
    })
    .subtitle(subtitle)
    .section(Section::Destinations)
    .available(AppState::can_read_overview)
    .when(no_surface_over_page)
    .targets(move |s| {
        let target = |id: &str, name: &str| Target {
            id: id.to_owned(),
            title: format!("{name} · {title}"),
        };
        let mut projects: Vec<Target> = s
            .ordered_projects()
            .into_iter()
            .map(|project| target(&project.project_id(), project.display_name()))
            .collect();
        // A page can belong to a project that Overview doesn't list. It still links to the others.
        if let Some(open) = s.route.active_project()
            && !projects.iter().any(|project| project.id == open)
        {
            let name = s.project_by_id(open).map_or(open, |p| p.display_name());
            projects.push(target(open, name));
        }
        projects.retain(|project| shows(s, &project.id));
        projects
    })
}

/// During setup, only the instance's own pages link to one another.
fn configures(state: &AppState) -> bool {
    let shown = Some(OperatorView::Configuration);
    state.shows_view(OperatorView::Configuration)
        && (!state.in_setup() || state.route.operator_view() == shown)
}

/// An upgrade that waits links to the settings, during setup too.
fn opens_settings(state: &AppState) -> bool {
    let needs = state.overview.as_ref().map_or(&[][..], |o| o.needs_you());
    let upgrade_waits = needs.iter().any(|need| need.tag() == "UpgradeDrainNeed");
    administers(state)
        || upgrade_waits && state.shows_view(OperatorView::Configuration) && state.is_admin()
}

fn administers(state: &AppState) -> bool {
    configures(state) && state.is_admin()
}

fn configures_project(state: &AppState, _project: &str) -> bool {
    state.shows_view(OperatorView::ProjectConfiguration)
}

fn destinations() -> Vec<Command> {
    vec![
        destination(
            ids::NAV_OVERVIEW,
            "Overview",
            "Attention, active runs, and workers",
            Route::Overview,
            |_| true,
        )
        .chord(primary('1')),
        destination(
            ids::NAV_CONVERSATIONS,
            "Conversations",
            "Supervisor threads",
            Route::Conversations,
            AppState::shows_conversations,
        ),
        destination(
            ids::NAV_SETUP,
            "Setup",
            "GitHub identity and providers",
            Route::Setup,
            |s| s.in_setup() || s.route == Route::Setup,
        ),
        project_page(
            ids::NAV_BOARD,
            "Board",
            "Lanes and tasks",
            |project| Route::Board { project },
            |_, _| true,
        ),
        project_page(
            ids::NAV_TASKS,
            "Tasks",
            "Tasks, runs, and usage",
            |project| Route::Tasks { project },
            |_, _| true,
        ),
        project_page(
            ids::NAV_LOOPS,
            "Loops",
            "Triggers and pause state",
            |project| Route::Loops { project },
            |_, _| true,
        ),
        project_page(
            ids::NAV_PROJECT_SETTINGS,
            "Settings",
            "Repositories and labels",
            |project| Route::ProjectSettings { project },
            configures_project,
        ),
        project_page(
            ids::NAV_PROJECT_ACCESS,
            "Access",
            "Role bindings and grants",
            |project| Route::ProjectAccess { project },
            configures_project,
        ),
        project_page(
            ids::NAV_PROJECT_HISTORY,
            "History",
            "Configuration revisions",
            |project| Route::ProjectHistory { project },
            |s, project| {
                configures_project(s, project) && (s.is_admin() || s.can("maintain", Some(project)))
            },
        ),
        destination(
            ids::PROJECT_NEW,
            "New project",
            "",
            Route::NewProject,
            |s| !s.in_setup() && administers(s),
        ),
        destination(
            ids::NAV_AGENTS,
            "Instance · Agents",
            "Models and personas",
            Route::Agents,
            administers,
        ),
        destination(
            ids::NAV_WORKERS,
            "Instance · Workers",
            "Pools and preflight",
            Route::Workers,
            administers,
        ),
        destination(
            ids::NAV_PLUGINS,
            "Instance · Plugins",
            "Installed plugins",
            Route::Plugins,
            administers,
        ),
        destination(
            ids::NAV_MEMBERS,
            "Instance · Members",
            "Members and GitHub logins",
            Route::Members,
            |s| !s.in_setup() && s.shows_view(OperatorView::Members) && s.is_admin(),
        ),
        destination(
            ids::NAV_SETTINGS,
            "Instance · Settings",
            "Providers, repositories, and upgrades",
            Route::InstanceSettings,
            opens_settings,
        ),
        destination(
            ids::NAV_ACCESS,
            "Instance · Access",
            "Role bindings and grants",
            Route::InstanceAccess,
            configures,
        ),
        destination(
            ids::NAV_HISTORY,
            "Instance · History",
            "Configuration revisions",
            Route::InstanceHistory,
            administers,
        ),
        destination(
            ids::NAV_TOKENS,
            "Tokens",
            "API access tokens",
            Route::Tokens,
            |_| true,
        )
        // Without access to a project, a member still manages their own tokens.
        .available(|s| !s.can_read_overview() || shell::lists_tokens(s)),
    ]
}

/// Commands on one row of a list. They name no targets, so the palette leaves them out: it finds
/// tasks and runs by searching.
fn row_commands() -> Vec<Command> {
    let opens = |id, run: fn(&mut AppState, &str, &mut Tx)| {
        Command::on_target(id, run)
            .available(AppState::can_read_overview)
            .when(no_surface_over_page)
    };
    vec![
        opens(ids::TASK_OPEN, |s, target, tx| {
            if let Some(route) = task_route(target) {
                s.request_navigate_tx(route, tx);
            }
        })
        .target_form(|target| task_route(target).is_some()),
        opens(ids::RUN_OPEN, |s, target, _| match target.split_once('/') {
            Some((project, run)) => {
                let project = (!project.is_empty()).then(|| project.to_owned());
                s.open_project_run(run.to_owned(), project);
            }
            None => s.open_run_drawer(target.to_owned()),
        })
        .target_form(|target| !target.ends_with('/')),
        opens(ids::LOOP_OPEN, settings::agents::open_loop),
        opens(ids::AGENT_OPEN, |s, agent, tx| {
            let agent = agent.to_owned();
            s.request_navigate_tx(Route::AgentDetail { agent }, tx);
        }),
        opens(ids::WORKER_OPEN, |s, worker, tx| {
            let worker = worker.to_owned();
            s.request_navigate_tx(Route::WorkerDetail { worker }, tx);
        }),
        opens(ids::HISTORY_OPEN, |s, entity, _| {
            if let Some((kind, identifier)) = entity.split_once('/') {
                s.open_entity_history(Route::InstanceHistory, kind, identifier);
            }
        })
        .target_form(|target| {
            let entity = target.split_once('/');
            entity.is_some_and(|(kind, name)| !kind.is_empty() && !name.is_empty())
        }),
        opens(ids::CONVERSATION_OPEN, |s, id, tx| {
            s.show_conversation(id.to_owned(), tx);
        }),
        Command::new(
            ids::CONVERSATION_NEW_INSTANCE,
            "New conversation",
            AppState::compose_instance_conversation,
        )
        .unlisted()
        .available(starts_conversations)
        .when(no_surface_over_page),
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
        .available(|s| s.shows_conversations() && s.server.url.is_some()),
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
        Command::on_target(ids::SIDEBAR_FOLD, |s, key, _| {
            s.set_sidebar_open(key, false);
        }),
        Command::on_target(ids::SIDEBAR_UNFOLD, |s, key, _| {
            s.set_sidebar_open(key, true);
        }),
    ]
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

/// Names a run for [`ids::RUN_OPEN`] with its own project, as `core/4f2a`. Without a known
/// project, the target starts with the slash.
pub(crate) fn run_target(project: Option<&str>, run: &str) -> CommandCall {
    ids::RUN_OPEN.on(format!("{}/{run}", project.unwrap_or_default()))
}

/// Names a task for [`ids::TASK_OPEN`], as `core/acme/app#142`.
pub(crate) fn task_target(project: &str, repository: &str, number: u64) -> CommandCall {
    ids::TASK_OPEN.on(format!("{project}/{repository}#{number}"))
}

/// Reads the target that [`task_target`] writes.
pub(crate) fn task_route(target: &str) -> Option<Route> {
    let (item, number) = target.rsplit_once('#')?;
    // The repository is the last two parts: a task of no known project goes by its repository
    // in place of the project, which then holds a slash too.
    let (start, _) = item.rmatch_indices('/').nth(1)?;
    let (project, repository) = (&item[..start], &item[start + 1..]);
    Some(Route::TaskDetail {
        project: project.to_owned(),
        repository: repository.to_owned(),
        number: number.parse().ok()?,
    })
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
            .when(|s, tx| !s.palette_open && !tx.text_focused() && !loops::covers_flow(s))
    };
    vec![
        Command::new(ids::FLOW_SAVE, "Save the Flow", |s, _| {
            loops::save_flow_changes(s);
        })
        .section(Section::Page)
        .chord(primary('s'))
        .available(loops::can_save)
        .when(|s, _| !s.palette_open && !loops::shows_source(s)),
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
        (ids::NEED_APPROVE, Optional),
        (ids::NEED_CANCEL, Optional),
        (ids::NEED_RESET_BUDGET, Optional),
        (ids::NEED_DISMISS, Optional),
        (ids::NEED_UNDO_DISMISS, Optional),
        (ids::NEED_RETRY, Optional),
        (ids::NEED_PICK_OUTCOME, Required),
        (ids::NEED_APPLY_CI_LABELS, Optional),
        // It deletes work without asking, so a key has to name the entry.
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
    std::iter::once(save).chain(others).collect()
}
