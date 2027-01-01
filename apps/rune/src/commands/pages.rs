//! The commands that open pages, and the targets that name one page of many.
//!
//! [`page_call`] gives the command of any page.

use rune::{ChordMod, Tx};
use usine_rune_core::api::types::OperatorView;

use super::first_party::{no_surface_over_page, primary, starts_conversations};
use super::{Command, CommandCall, CommandId, CommandScope, Outcome, Section, Target, ids};
use crate::plugins::full_id;
use crate::state::{AppState, Destination, Route, SupervisorPart};
use crate::ui::components::{percent_encode, web_path};
use crate::ui::settings::agents::loop_project_target;
use crate::ui::{app_settings, shell, updates};

const SCOPE: CommandScope = CommandScope(());

pub(super) fn commands() -> Vec<Command> {
    let mut commands: Vec<Command> = destinations()
        .into_iter()
        .map(|page| match page.id.area() {
            "nav" => page.open_to_plugins(),
            _ => page,
        })
        .collect();
    commands.push(app_settings_command());
    commands.push(instance_upgrade_command());
    commands.extend(row_commands());
    commands.extend(settings_commands());
    commands.extend(surface_commands());
    commands
}

/// The command that opens `route`.
pub(crate) fn page_call(route: &Route) -> CommandCall {
    let project_page = |id: CommandId, project: &String| id.on(project.as_str());
    match route {
        Route::Overview => ids::NAV_OVERVIEW.into(),
        Route::Board { project } => project_page(ids::NAV_BOARD, project),
        Route::Tasks { project } => project_page(ids::NAV_TASKS, project),
        Route::TaskDetail {
            project,
            repository,
            number,
        } => task_target(project, repository, *number),
        Route::RunDetail { project, run_id } => run_page_target(project.as_deref(), run_id),
        Route::Loops { project } => project_page(ids::NAV_LOOPS, project),
        Route::Conversations => ids::NAV_CONVERSATIONS.into(),
        Route::Setup => ids::NAV_SETUP.into(),
        Route::NewProject => ids::PROJECT_NEW.into(),
        Route::ProjectSettings { project } => project_page(ids::NAV_PROJECT_SETTINGS, project),
        Route::ProjectRepository {
            project,
            repository,
        } => repository_target(Some(project), repository),
        Route::ProjectAccess { project } => project_page(ids::NAV_PROJECT_ACCESS, project),
        Route::ProjectBinding { project, binding } => binding_target(Some(project), binding),
        Route::ProjectHistory { project } => project_page(ids::NAV_PROJECT_HISTORY, project),
        Route::Agents => ids::NAV_AGENTS.into(),
        Route::AgentDetail { agent } => ids::AGENT_OPEN.on(agent.as_str()),
        Route::Workers => ids::NAV_WORKERS.into(),
        Route::WorkerDetail { worker } => ids::WORKER_OPEN.on(worker.as_str()),
        Route::Plugins => ids::NAV_PLUGINS.into(),
        Route::PluginDetail { name } => ids::PLUGIN_OPEN.on(name.as_str()),
        Route::Members => ids::NAV_MEMBERS.into(),
        Route::InstanceSettings => ids::NAV_SETTINGS.into(),
        Route::NewInstanceRule => ids::RULE_NEW.into(),
        Route::InstanceRule { rule } => rule_target(rule),
        Route::InstanceRepository { repository } => repository_target(None, repository),
        Route::InstanceAccess => ids::NAV_ACCESS.into(),
        Route::InstanceBinding { binding } => binding_target(None, binding),
        Route::InstanceHistory => ids::NAV_HISTORY.into(),
        Route::Tokens => ids::NAV_TOKENS.into(),
        Route::AppSettings => ids::SETTINGS_OPEN.into(),
        Route::PluginPage { plugin, page } => ids::PAGE_OPEN.on(full_id(plugin, page)),
    }
}

fn destination(
    id: CommandId,
    title: &'static str,
    subtitle: &'static str,
    route: Route,
    shows: fn(&AppState) -> bool,
) -> Command {
    let path = web_path(&route);
    let page = Destination::from(route.clone());
    Command::new(id, title, move |s, tx| {
        s.open_page(SCOPE, route.clone(), tx);
    })
    .opens_page()
    .destination(move |_, _| Some(page.clone()))
    .address(move |_, _| path.clone())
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
        s.open_page(SCOPE, route(project.to_owned()), tx);
    })
    .opens_page()
    .destination(move |_, project| Some(route(project.to_owned()).into()))
    .address(move |_, project| web_path(&route(project.to_owned())))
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
        // History links to one that waits for a restart.
        for open in s
            .route
            .active_project()
            .into_iter()
            .chain(history_projects(s))
        {
            if !projects.iter().any(|project| project.id == open) {
                let name = s.project_by_id(open).map_or(open, |p| p.display_name());
                projects.push(target(open, name));
            }
        }
        projects.retain(|project| shows(s, &project.id));
        projects
    })
}

/// The projects that the open **History** links to.
fn history_projects(state: &AppState) -> impl Iterator<Item = &str> {
    let shown = matches!(
        state.route,
        Route::InstanceHistory | Route::ProjectHistory { .. }
    );
    let revisions = state.history_ui.revisions.iter().filter(move |_| shown);
    revisions
        .flat_map(|revision| &revision.existing)
        .filter(|entity| entity.key.kind == "project")
        .map(|entity| entity.key.identifier.as_str())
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
        .chord(primary('o').with(ChordMod::Shift)),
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
                let history = Route::ProjectHistory {
                    project: project.to_owned(),
                };
                configures_project(s, project) && s.can_access_route(&history)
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

/// Opens the page that upgrades the instance, for every member: unlike a link to the settings, it
/// follows from a notice, and the page says when a member can't open it.
fn instance_upgrade_command() -> Command {
    Command::new(
        ids::UPDATES_OPEN_INSTANCE_UPGRADE,
        updates::HELD_LABEL,
        |s, tx| s.open_page(SCOPE, Route::InstanceSettings, tx),
    )
    .opens_page()
    .address(|_, _| web_path(&Route::InstanceSettings))
    .available(|s| s.updater.held)
    .when(no_surface_over_page)
}

/// The page also opens on a screen without the shell, in the whole window.
fn app_settings_command() -> Command {
    Command::new(ids::SETTINGS_OPEN, "App settings", open_app_settings)
        .opens_page()
        .destination(|_, _| Some(Route::AppSettings.into()))
        .address(|_, _| web_path(&Route::AppSettings))
        .subtitle("Theme and other preferences of this app")
        .section(Section::Destinations)
        .chord(primary(','))
        .available(app_settings::has_rows)
        .when(no_surface_over_page)
}

fn open_app_settings(state: &mut AppState, tx: &mut Tx) {
    shell::make_room_for_dialog(state);
    if shell::shows_shell(state) {
        state.open_page(SCOPE, Route::AppSettings, tx);
    } else {
        state.cover_with_app_settings();
    }
}

/// Opens **App settings** at **Supervisor**, which only the shell shows.
pub(super) fn open_supervisor_settings(state: &mut AppState, part: SupervisorPart, tx: &mut Tx) {
    shell::make_room_for_dialog(state);
    state.open_page(SCOPE, Destination::Supervisor(part), tx);
}

/// A command on the item that its target names. It names no targets of its own, so the palette
/// leaves it out: it finds tasks and runs by searching. By default it reads any target that isn't
/// empty.
fn on_item<R: Outcome>(
    id: CommandId,
    run: impl Fn(&mut AppState, &str, &mut Tx) -> R + 'static,
) -> Command {
    Command::on_target(id, run)
        .target_form(|target| !target.is_empty())
        .available(AppState::can_read_overview)
        .when(no_surface_over_page)
}

/// Like [`on_item`], for a command that opens a page.
fn opens<R: Outcome>(
    id: CommandId,
    run: impl Fn(&mut AppState, &str, &mut Tx) -> R + 'static,
) -> Command {
    on_item(id, run).opens_page()
}

/// Opens what `find` finds for the target.
pub(super) fn opens_destination(
    id: CommandId,
    find: impl Fn(&AppState, &str) -> Option<Destination> + Clone + 'static,
) -> Command {
    let page = find.clone();
    opens(id, move |s, target, tx| {
        let Some(page) = page(s, target) else {
            return false;
        };
        s.open_page(SCOPE, page, tx);
        true
    })
    .destination(find)
}

/// Opens the page that `read` finds in the target.
fn opens_route(id: CommandId, read: fn(&str) -> Option<Route>) -> Command {
    opens_destination(id, move |_, target| Some(read(target)?.into()))
        .address(move |_, target| web_path(&read(target)?))
        .target_form(move |target| read(target).is_some())
}

/// Like [`opens_route`], for a page that only some members can access.
fn opens_restricted(id: CommandId, read: fn(&str) -> Option<Route>) -> Command {
    opens_destination(id, move |s, target| {
        let route = read(target).filter(|route| s.can_access_route(route))?;
        Some(route.into())
    })
    .address(move |_, target| web_path(&read(target)?))
    .target_form(move |target| read(target).is_some())
}

/// Commands on one row of a list.
fn row_commands() -> Vec<Command> {
    vec![
        opens_route(ids::TASK_OPEN, task_route).open_to_plugins(),
        opens(ids::RUN_OPEN, |s, target, tx| {
            let (project, run) = run_and_project(s, target);
            s.open_run(SCOPE, project, run, tx);
        })
        .destination(run_destination)
        .address(run_address)
        .target_form(names_run)
        .full_target(full_run)
        .open_to_plugins(),
        opens_destination(ids::LOOP_OPEN, |s, name| {
            Some(Destination::Loop {
                project: loop_project_target(s, name)?,
                name: name.to_owned(),
            })
        })
        .address(|s, name| {
            let project = loop_project_target(s, name)?;
            let name = name.split_once('/').map_or(name, |(_, name)| name);
            let loops = web_path(&Route::Loops { project })?;
            Some(format!("{loops}/{}", percent_encode(name)))
        })
        .target_form(has_all_parts)
        .open_to_plugins(),
        opens_destination(ids::AGENT_OPEN, |_, agent| {
            let agent = agent.to_owned();
            Some(Route::AgentDetail { agent }.into())
        })
        .address(|_, agent| {
            let agent = agent.to_owned();
            web_path(&Route::AgentDetail { agent })
        })
        .open_to_plugins(),
        opens_destination(ids::WORKER_OPEN, |_, worker| {
            let worker = worker.to_owned();
            Some(Route::WorkerDetail { worker }.into())
        })
        .address(|_, worker| {
            let worker = worker.to_owned();
            web_path(&Route::WorkerDetail { worker })
        })
        .open_to_plugins(),
        opens_destination(ids::HISTORY_OPEN, |_, target| history_destination(target))
            .target_form(|target| history_destination(target).is_some())
            .open_to_plugins(),
        opens_destination(ids::CONVERSATION_OPEN, |_, id| {
            Some(Destination::conversation(id))
        })
        .address(|_, id| Some(format!("/?conversation={}", percent_encode(id))))
        .open_to_plugins(),
        Command::new(
            ids::CONVERSATION_NEW_INSTANCE,
            "New conversation",
            |s, tx| {
                s.open_page(SCOPE, s.new_instance_conversation(), tx);
            },
        )
        .opens_page()
        .destination(|s, _| Some(s.new_instance_conversation()))
        .unlisted()
        .available(starts_conversations)
        .when(no_surface_over_page),
    ]
}

/// Commands on the pages that the settings of a project or of the instance link to.
fn settings_commands() -> Vec<Command> {
    vec![
        opens_restricted(ids::REPOSITORY_OPEN, repository_route),
        opens_route(ids::BINDING_OPEN, binding_route),
        opens_destination(ids::BINDING_NEW, |_, login| {
            let login = (!login.is_empty()).then(|| login.to_owned());
            Some(Destination::NewBinding { login })
        })
        // Without a member, the form starts empty.
        .default_target(|_| Some(String::new()))
        .target_form(|_| true)
        .unlisted()
        // Only an administrator gets the form.
        .available(|s| s.can_read_overview() && s.is_admin()),
        opens_restricted(ids::RULE_OPEN, |target| {
            Some(Route::InstanceRule {
                rule: unescaped(target)?,
            })
        }),
        Command::new(ids::RULE_NEW, "New rule", |s, tx| {
            s.open_page(SCOPE, Route::NewInstanceRule, tx);
        })
        .opens_page()
        .destination(|_, _| Some(Route::NewInstanceRule.into()))
        .unlisted()
        .available(|s| s.can_read_overview() && s.can_access_route(&Route::NewInstanceRule))
        .when(no_surface_over_page),
        opens_restricted(ids::PLUGIN_OPEN, |plugin| {
            let name = plugin.to_owned();
            has_all_parts(&name).then_some(Route::PluginDetail { name })
        }),
    ]
}

/// Commands on the run drawer and the supervisor panel.
fn surface_commands() -> Vec<Command> {
    vec![
        opens_destination(ids::RUN_OPEN_PAGE, run_destination)
            .address(run_address)
            .target_form(names_run)
            .full_target(full_run)
            .default_target(|s| {
                let (project, run) = s.drawer_run()?;
                run_page_target(project.as_deref(), run).target
            })
            .titled(|_| "Open run page".into())
            .section(Section::Page),
        on_item(ids::RUN_OPEN_DRAWER, |s, target, _| {
            let (project, run) = run_and_project(s, target);
            s.open_run_drawer(SCOPE, project, run);
        })
        // The page of a run and the drawer show one run.
        .available(|s| s.can_read_overview() && !matches!(s.route, Route::RunDetail { .. }))
        .target_form(names_run)
        .full_target(full_run)
        .open_to_plugins(),
        on_item(ids::SUPERVISOR_OPEN, |s, conversation, _| {
            s.open_supervisor(SCOPE, conversation);
        }),
        Command::new(
            ids::SUPERVISOR_OPEN_PAGE,
            "Open conversations page",
            |s, tx| {
                if let Some(destination) = s.panel_destination() {
                    s.open_page(SCOPE, destination, tx);
                }
            },
        )
        .opens_page()
        .section(Section::Page)
        .available(|s| s.can_read_overview() && s.panel_destination().is_some())
        .when(no_surface_over_page),
    ]
}

/// Whether no part of `path` between its slashes is empty.
fn has_all_parts(path: &str) -> bool {
    path.split('/').all(|part| !part.is_empty())
}

/// Writes a name that can hold any text, for a target that refuses empty parts. `%` becomes `%25`.
/// In a name with an empty part, such as `/ops/admin`, each slash becomes `%2F`.
fn escaped(name: &str) -> String {
    let name = name.replace('%', "%25");
    if has_all_parts(&name) {
        name
    } else {
        name.replace('/', "%2F")
    }
}

/// Reads the name that [`escaped`] writes. Returns `None` when a part is empty.
fn unescaped(name: &str) -> Option<String> {
    has_all_parts(name).then(|| name.replace("%2F", "/").replace("%25", "%"))
}

/// Names a run for [`ids::RUN_OPEN`] with its own project, as `core/4f2a`. Without a known
/// project, the target starts with the slash.
pub(crate) fn run_target(project: Option<&str>, run: &str) -> CommandCall {
    ids::RUN_OPEN.on(run_in(project, run))
}

/// Names a run for [`ids::RUN_OPEN_PAGE`], in the form of [`run_target`].
pub(crate) fn run_page_target(project: Option<&str>, run: &str) -> CommandCall {
    ids::RUN_OPEN_PAGE.on(run_in(project, run))
}

fn run_in(project: Option<&str>, run: &str) -> String {
    format!("{}/{run}", project.unwrap_or_default())
}

/// Whether [`run_and_project`] can read `target`.
fn names_run(target: &str) -> bool {
    match target.strip_prefix('/') {
        Some(run) => !run.is_empty() && !run.contains('/'),
        None => has_all_parts(target),
    }
}

/// Reads the target that [`run_target`] writes. A run on its own is one of the project on screen.
fn run_and_project(state: &AppState, target: &str) -> (Option<String>, String) {
    match target.rsplit_once('/') {
        Some((project, run)) => {
            let project = (!project.is_empty()).then(|| project.to_owned());
            (project, run.to_owned())
        }
        None => {
            let project = state.route.active_project().map(str::to_owned);
            (project, target.to_owned())
        }
    }
}

fn run_destination(state: &AppState, target: &str) -> Option<Destination> {
    let (project, run_id) = run_and_project(state, target);
    Some(Route::RunDetail { project, run_id }.into())
}

/// The page of a run is in the project of its loop, which can differ from the one on screen.
fn run_address(state: &AppState, target: &str) -> Option<String> {
    let (project, run_id) = run_and_project(state, target);
    let own = || state.project_of_run(state.run_summary(&run_id)?);
    let project = match target.contains('/') {
        true => project.or_else(own),
        false => own().or(project),
    };
    web_path(&Route::RunDetail { project, run_id })
}

/// Writes `target` with the project that [`run_and_project`] reads from it.
fn full_run(state: &AppState, target: &str) -> String {
    let (project, run) = run_and_project(state, target);
    run_in(project.as_deref(), &run)
}

/// Names a task for [`ids::TASK_OPEN`], as `core/acme/app#142`.
pub(crate) fn task_target(project: &str, repository: &str, number: u64) -> CommandCall {
    ids::TASK_OPEN.on(format!("{project}/{repository}#{number}"))
}

/// Reads the target that [`task_target`] writes.
pub(crate) fn task_route(target: &str) -> Option<Route> {
    let (item, number) = target.rsplit_once('#')?;
    if !has_all_parts(item) {
        return None;
    }
    let (project, repository) = project_and_repository(item);
    Some(Route::TaskDetail {
        project: project?.to_owned(),
        repository: repository.to_owned(),
        number: number.parse().ok()?,
    })
}

/// Splits `core/acme/app`. The repository is the last two parts: a task of no known project goes
/// by its repository in place of the project, which then holds a slash too.
fn project_and_repository(target: &str) -> (Option<&str>, &str) {
    match target.rmatch_indices('/').nth(1) {
        Some((at, _)) => (Some(&target[..at]), &target[at + 1..]),
        None => (None, target),
    }
}

/// Names a repository for [`ids::REPOSITORY_OPEN`], as `core/acme/app`, or as `acme/app` for its
/// page in the instance's settings.
pub(crate) fn repository_target(project: Option<&str>, repository: &str) -> CommandCall {
    ids::REPOSITORY_OPEN.on(match project {
        Some(project) => format!("{project}/{repository}"),
        None => repository.to_owned(),
    })
}

fn repository_route(target: &str) -> Option<Route> {
    let (project, repository) = project_and_repository(target);
    if !has_all_parts(target) || !repository.contains('/') {
        return None;
    }
    let repository = repository.to_owned();
    Some(match project {
        Some(project) => Route::ProjectRepository {
            project: project.to_owned(),
            repository,
        },
        None => Route::InstanceRepository { repository },
    })
}

/// Names a supervisor rule for [`ids::RULE_OPEN`].
pub(crate) fn rule_target(rule: &str) -> CommandCall {
    ids::RULE_OPEN.on(escaped(rule))
}

/// Names a role binding for [`ids::BINDING_OPEN`], as `core/ada`, or as `ada` for one of the
/// instance. One of the instance with a slash in its name starts with another slash.
pub(crate) fn binding_target(project: Option<&str>, binding: &str) -> CommandCall {
    let binding = escaped(binding);
    ids::BINDING_OPEN.on(match project {
        Some(project) => format!("{project}/{binding}"),
        None if binding.contains('/') => format!("/{binding}"),
        None => binding,
    })
}

fn binding_route(target: &str) -> Option<Route> {
    let (project, binding) = target.split_once('/').unwrap_or(("", target));
    let binding = unescaped(binding)?;
    Some(if project.is_empty() {
        Route::InstanceBinding { binding }
    } else {
        Route::ProjectBinding {
            project: project.to_owned(),
            binding,
        }
    })
}

/// Names an entity for [`ids::HISTORY_OPEN`], as `loop/core/implement@core`, or as `agent/coder`
/// in the instance's history. There, an identifier with an `@` ends with another one.
pub(crate) fn history_target(project: Option<&str>, kind: &str, identifier: &str) -> CommandCall {
    let identifier = escaped(identifier);
    ids::HISTORY_OPEN.on(match project {
        Some(project) => format!("{kind}/{identifier}@{project}"),
        None if identifier.contains('@') => format!("{kind}/{identifier}@"),
        None => format!("{kind}/{identifier}"),
    })
}

/// Reads the target that [`history_target`] writes.
fn history_destination(target: &str) -> Option<Destination> {
    let (kind, entity) = target.split_once('/')?;
    let (identifier, project) = entity.rsplit_once('@').unwrap_or((entity, ""));
    let project = (!project.is_empty()).then_some(project);
    if kind.is_empty() || !project.is_none_or(has_all_parts) {
        return None;
    }
    Some(Destination::History {
        project: project.map(str::to_owned),
        kind: Some(kind.to_owned()),
        identifier: unescaped(identifier)?,
    })
}
