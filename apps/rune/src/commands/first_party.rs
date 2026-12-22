//! The commands that the app registers when it starts.

use rune::{Chord, ChordKey, ChordMod, Tx};
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use super::{Command, CommandCall, CommandId, PageTarget, Section, Target, ids};
use crate::state::{AppState, Route};
use crate::ui::{loops, palette, shell};

const fn key(c: char) -> Chord {
    Chord::new(ChordKey::Char(c))
}

const fn primary(c: char) -> Chord {
    key(c).with(ChordMod::Primary)
}

pub(super) fn commands() -> Vec<Command> {
    let mut commands = destinations();
    commands.extend(actions());
    commands.extend(loop_commands());
    commands.extend(page_commands());
    commands
}

fn actions() -> Vec<Command> {
    let mut sidebar = Command::new(ids::SIDEBAR_TOGGLE, "Toggle sidebar", |s, _| {
        s.sidebar_ui.account_menu_open = false;
        s.sidebar.toggle();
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
        .available(|s| leaves_page(s) && s.shows_conversations() && s.can_start_conversation()),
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
            s.send(AppCommand::ReloadKeymap);
        }),
        Command::new(ids::PALETTE_OPEN, "Jump", |s, _| palette::toggle(s))
            .unlisted()
            .chord(primary('k'))
            .available(|s| {
                s.can_read_overview() && (s.palette_open || !shell::dialog_blocks_palette(s))
            })
            .when(|_, _| true),
    ]
}

/// Whether the operator can go to another page. A dialog would close without asking.
fn leaves_page(state: &AppState) -> bool {
    state.can_read_overview() && !shell::dialog_open(state)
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
    .available(move |s| leaves_page(s) && shows(s))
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
    .available(leaves_page)
    .targets(move |s| {
        let projects = s.ordered_projects().into_iter().map(|project| Target {
            id: project.project_id().into_owned(),
            title: format!("{} · {title}", project.display_name()),
        });
        projects.filter(|project| shows(s, &project.id)).collect()
    })
}

fn configures(state: &AppState) -> bool {
    !state.in_setup() && state.shows_view(OperatorView::Configuration)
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
            |s| s.overview.as_ref().is_some_and(|o| o.is_needs_setup()),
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
            ids::NAV_NEW_PROJECT,
            "New project",
            "",
            Route::NewProject,
            administers,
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
            administers,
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
            |s| !s.in_setup() && s.shows_view(OperatorView::Tokens),
        ),
        // The palette finds tasks and runs by searching, so these list no targets.
        Command::on_target(ids::TASK_OPEN, |s, target, tx| {
            if let Some(route) = task_route(target) {
                s.request_navigate_tx(route, tx);
            }
        })
        .available(leaves_page),
        Command::on_target(ids::RUN_OPEN, |s, run, _| s.open_run_drawer(run.to_owned()))
            .available(leaves_page),
    ]
}

/// Names a task for [`ids::TASK_OPEN`], as `core/acme/app#142`.
pub(crate) fn task_target(project: &str, repository: &str, number: u64) -> CommandCall {
    ids::TASK_OPEN.on(format!("{project}/{repository}#{number}"))
}

/// Reads the target that [`task_target`] writes.
pub(crate) fn task_route(target: &str) -> Option<Route> {
    let (item, number) = target.rsplit_once('#')?;
    let (project, repository) = item.split_once('/')?;
    Some(Route::TaskDetail {
        project: project.to_owned(),
        repository: repository.to_owned(),
        number: number.parse().ok()?,
    })
}

fn loop_commands() -> Vec<Command> {
    let flow = |id, title, run: fn(&mut AppState)| {
        Command::new(id, title, move |s, _| run(s))
            .section(Section::Page)
            .available(loops::flow_in_view)
            .when(|s: &AppState, tx: &Tx| !s.palette_open && !tx.text_focused())
    };
    vec![
        Command::new(ids::LOOPS_SAVE, "Save the Flow", |s, _| {
            loops::save_flow_changes(s);
        })
        .section(Section::Page)
        .chord(primary('s'))
        .available(loops::can_save)
        .when(|s, _| !s.palette_open && !loops::shows_source(s)),
        flow(ids::FLOW_ZOOM_IN, "Zoom in", |s| s.loops_ui.zoom_in())
            .chord(key('+'))
            .chord(key('='))
            .chord(primary('+'))
            .chord(primary('=')),
        flow(ids::FLOW_ZOOM_OUT, "Zoom out", |s| s.loops_ui.zoom_out())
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
        (ids::MEMBER_ADD, None),
        (ids::UPGRADE_CHECK, None),
        (ids::UPGRADE_START, Required),
    ];
    let others = others
        .into_iter()
        .map(|(id, target)| Command::on_page(id, target));
    std::iter::once(save).chain(others).collect()
}
