//! The breadcrumb trail and task/run breadcrumb label resolution for `ui::shell`. The trail is over
//! the page while the top bar has the tabs, and else in the top bar.

mod history;

use rune::{Cursor, El, MotionIntent, Span, Tx, icon, row, text};
use usine_rune_core::api::types::{FactoryOverview, is_pr_kind, repository_project_slug};

use crate::commands::{CommandCall, OpensPage, ids, task_target};
use crate::state::{AppState, PageList, Route, RowItem};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{HasRowMenu, repository_mark_with_pixels};
use crate::ui::{run::parts, task_detail};

/// How far a link in the trail draws its label from its own left edge.
pub(super) const LINK_PADDING: f32 = 4.0;

/// Whether the trail links to `page`. While its command can't run, a crumb is plain text.
pub(crate) fn links_to(state: &AppState, page: &CommandCall) -> bool {
    state.commands.can_run(page, state)
}

/// A parent page in the trail.
fn breadcrumb_parent(page: CommandCall, state: &AppState) -> El {
    let theme = &state.theme;
    let crumb = row().shrink().min_w(0.0).px(LINK_PADDING).py(2.0);
    if !links_to(state, &page) {
        return crumb;
    }
    let row = format!("crumb-{page}");
    let of = RowItem::Page {
        list: PageList::Breadcrumbs,
        page: page.clone(),
    };
    let crumb = match state.row_menu_open(&of) {
        true => crumb.fill(theme.colors.hover_subtle),
        false => crumb,
    };
    crumb
        .key(row)
        .row_menu(of)
        .role("button")
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .opens_page(page.clone())
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link_at_once(page.clone(), tx);
        })
}

fn breadcrumb_label(label: String, theme: &UsineTheme) -> El {
    text(label)
        .font(theme.kit.ty.ui)
        .color(theme.colors.text_muted)
        .truncate()
        .shrink()
        .min_w(0.0)
}

fn breadcrumb_link(label: String, page: impl Into<CommandCall>, state: &AppState) -> El {
    breadcrumb_parent(page.into(), state).child(breadcrumb_label(label, &state.theme))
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
    breadcrumb_parent(ids::NAV_BOARD.on(project_id), state)
        .gap(6.0)
        .center_y()
        .children(repo_mark)
        .child(breadcrumb_label(label, theme))
}

fn breadcrumb_sep(theme: &UsineTheme) -> El {
    icon(&icons::CHEVRON_RIGHT, 12.0)
        .color(theme.colors.text_faint)
        .a11y_hidden()
}

/// The ID of the run on the page. A press copies the whole ID.
fn run_crumb(run_id: &str, state: &AppState) -> El {
    const CONTROL: &str = "breadcrumb-run-id";
    let theme = &state.theme;
    let label = format!("Run {}", parts::short_prefix(run_id, 8));
    let id = Span::new(4, label.len()).mono().size(12.0);
    let copied = state.just_copied(CONTROL);
    let mark = parts::copy_icon(copied, theme);
    let copies = run_id.to_owned();
    row()
        .key(CONTROL)
        .role("button")
        .label(label.clone())
        .help(if copied { "Copied" } else { "Copy run ID" })
        .shrink()
        .min_w(0.0)
        .h(24.0)
        .px(LINK_PADDING)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.hover_subtle)
        .hover_group()
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState, tx: &mut Tx| s.copy_run_id(&copies, CONTROL, tx))
        .child(
            text(label)
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .spans([id])
                .truncate()
                .shrink()
                .a11y_hidden(),
        )
        .child(if copied {
            mark
        } else {
            mark.group_opacity(0.0, 1.0)
        })
}

fn format_item_crumb_label(kind: &str, number: u64) -> String {
    if is_pr_kind(kind) {
        format!("Pull request #{number}")
    } else {
        format!("Issue #{number}")
    }
}

fn resolve_task_crumb_label(state: &AppState, repository: &str, number: u64) -> String {
    if let Some(active) = state
        .active_task
        .as_ref()
        .filter(|t| t.key.repository.eq_ignore_ascii_case(repository) && t.key.number == number)
        && let Some(task) = &active.task
        && let Some(item) = task
            .items
            .iter()
            .find(|i| i.number == task.number)
            .or_else(|| task_detail::header::origin_item(task))
    {
        // The page of a pull request names the task that it shows.
        return format_item_crumb_label(&item.kind, task.number);
    }

    if let Some(preview) = state
        .active_task
        .as_ref()
        .filter(|t| t.key.repository == repository && t.key.number == number)
        .and_then(|t| t.preview.as_ref())
    {
        return format_item_crumb_label(&preview.kind, number);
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
        if let Some(id) = identities
            .iter()
            .find(|id| id.item_key == item_key || id.items.iter().any(|m| m.item_key == item_key))
        {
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
            if let Some(card) =
                lane.items().iter().chain(folded_items.iter()).find(|c| {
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
        return parts::resolve_run_task_heading(detail, state).map(|h| RunCrumbTask {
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

/// Whether the page shows its path under the tabs: only when there are pages above it, because the
/// tab names the page itself. The kind of page decides, so that the row doesn't come and go while a
/// title loads.
pub(super) fn shows_path(state: &AppState) -> bool {
    match &state.route {
        Route::TaskDetail { .. }
        | Route::RunDetail { .. }
        | Route::ProjectSettings { .. }
        | Route::ProjectRepository { .. }
        | Route::ProjectAccess { .. }
        | Route::ProjectBinding { .. }
        | Route::ProjectHistory { .. }
        | Route::AgentDetail { .. }
        | Route::WorkerDetail { .. }
        | Route::PluginDetail { .. }
        | Route::NewInstanceRule
        | Route::InstanceRule { .. }
        | Route::InstanceRepository { .. }
        | Route::InstanceBinding { .. } => true,
        Route::InstanceHistory => !history::subject(state, None).is_empty(),
        Route::Overview
        | Route::Board { .. }
        | Route::Tasks { .. }
        | Route::Loops { .. }
        | Route::Conversations
        | Route::Setup
        | Route::NewProject
        | Route::Agents
        | Route::Workers
        | Route::Plugins
        | Route::Members
        | Route::InstanceSettings
        | Route::InstanceAccess
        | Route::Tokens
        | Route::AppSettings
        | Route::PluginPage { .. } => false,
    }
}

/// The path to the page on screen.
struct Trail {
    /// The section of the sidebar with the page, or the plugin that adds the page. It isn't a page.
    section: Option<String>,
    /// The pages above the one on screen, the farthest first.
    above: Vec<El>,
    here: El,
}

/// The path to the page on screen. Under the tabs, it has only the pages above that one.
pub(super) fn build_breadcrumbs(state: &AppState, theme: &UsineTheme) -> El {
    let Trail {
        section,
        above,
        here,
    } = trail(state, theme);
    let crumbs: Vec<El> = if state.tabs_on() {
        above
    } else {
        let section = section.map(|label| breadcrumb_section_label(&label, theme));
        section.into_iter().chain(above).chain([here]).collect()
    };
    let mut path = row()
        .key(format!("breadcrumbs-{:?}", state.route))
        .h(24.0)
        .gap(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .motion_intent(MotionIntent::CUT);
    for (at, crumb) in crumbs.into_iter().enumerate() {
        if at > 0 {
            path = path.child(breadcrumb_sep(theme));
        }
        path = path.child(crumb);
    }
    path
}

fn trail(state: &AppState, theme: &UsineTheme) -> Trail {
    let named = |label: &str| {
        text(label.to_owned())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink()
    };
    let project_link = |project: &str| breadcrumb_project_link(project, state, theme);
    let link = |label: &str, page: CommandCall| breadcrumb_link(label.to_owned(), page, state);
    let top = |here: El| Trail {
        section: None,
        above: Vec::new(),
        here,
    };
    let under = |above: Vec<El>, here: El| Trail {
        section: None,
        above,
        here,
    };
    let of_instance = |above: Vec<El>, here: El| Trail {
        section: Some("Instance".to_owned()),
        above,
        here,
    };
    match &state.route {
        Route::Overview => top(named("Overview")),
        Route::Board { project } => {
            let proj = state.project_by_id(project);
            let label = proj.map_or(project.as_str(), |p| p.display_name());
            let repo_mark = proj.map(|p| {
                repository_mark_with_pixels(
                    &p.repository,
                    16.0,
                    state.owner_avatar_pixels(&p.repository),
                    theme,
                )
            });
            top(row()
                .gap(6.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .children(repo_mark)
                .child(named(label)))
        }
        Route::Tasks { project } => under(vec![project_link(project)], named(Route::ALL_TASKS)),
        Route::TaskDetail {
            project,
            repository,
            number,
        } => under(
            vec![
                project_link(project),
                link(Route::ALL_TASKS, ids::NAV_TASKS.on(project)),
            ],
            named(&resolve_task_crumb_label(state, repository, *number)),
        ),
        Route::RunDetail { project, run_id } => {
            let resolved_task = resolve_run_crumb_task(state, run_id);
            let effective_project = project.clone().or_else(|| {
                resolved_task
                    .as_ref()
                    .and_then(|t| state.project_for_repository(&t.repository))
            });
            let mut above: Vec<El> = effective_project
                .as_deref()
                .map(project_link)
                .into_iter()
                .collect();
            if let Some(task) = resolved_task {
                let target_project =
                    effective_project.unwrap_or_else(|| repository_project_slug(&task.repository));
                let task_label = format_item_crumb_label(&task.kind, task.number);
                let page = task_target(&target_project, &task.repository, task.number);
                above.push(link(&task_label, page).key("breadcrumb-run-task"));
            }
            under(above, run_crumb(run_id, state))
        }
        Route::Loops { project } => under(vec![project_link(project)], named("Loops")),
        Route::Conversations => {
            let title = match state.page_conversation() {
                Some(id) => state.conversation_title(id),
                None => Some("New conversation"),
            };
            Trail {
                section: title.is_some().then(|| "Conversations".to_owned()),
                above: Vec::new(),
                here: named(title.unwrap_or("Conversations")),
            }
        }
        Route::Setup => top(named("Setup")),
        Route::NewProject => top(named("New project")),
        Route::ProjectSettings { project } => under(vec![project_link(project)], named("Settings")),
        Route::ProjectRepository {
            project,
            repository,
        } => under(
            vec![
                project_link(project),
                link("Settings", ids::NAV_PROJECT_SETTINGS.on(project)),
            ],
            breadcrumb_repository_current(repository, state, theme),
        ),
        Route::ProjectAccess { project } => under(vec![project_link(project)], named("Access")),
        Route::ProjectBinding { project, binding } => under(
            vec![
                project_link(project),
                link("Access", ids::NAV_PROJECT_ACCESS.on(project)),
            ],
            named(binding),
        ),
        Route::ProjectHistory { project } => {
            let mut above = vec![project_link(project)];
            above.extend(history::subject(state, Some(project)));
            under(above, named("History"))
        }
        Route::Agents => of_instance(Vec::new(), named("Agents")),
        Route::AgentDetail { agent } => {
            of_instance(vec![link("Agents", ids::NAV_AGENTS.into())], named(agent))
        }
        Route::Workers => of_instance(Vec::new(), named("Workers")),
        Route::WorkerDetail { worker } => of_instance(
            vec![link("Workers", ids::NAV_WORKERS.into())],
            named(worker),
        ),
        Route::Plugins => of_instance(Vec::new(), named("Plugins")),
        Route::PluginDetail { name } => {
            of_instance(vec![link("Plugins", ids::NAV_PLUGINS.into())], named(name))
        }
        Route::Members => of_instance(Vec::new(), named("Members")),
        Route::InstanceSettings => of_instance(Vec::new(), named("Settings")),
        Route::NewInstanceRule => of_instance(
            vec![link("Settings", ids::NAV_SETTINGS.into())],
            named("New supervisor rule"),
        ),
        Route::InstanceRule { rule } => of_instance(
            vec![link("Settings", ids::NAV_SETTINGS.into())],
            named(rule),
        ),
        Route::InstanceRepository { repository } => of_instance(
            vec![link("Settings", ids::NAV_SETTINGS.into())],
            breadcrumb_repository_current(repository, state, theme),
        ),
        Route::InstanceAccess => of_instance(Vec::new(), named("Access")),
        Route::InstanceBinding { binding } => {
            of_instance(vec![link("Access", ids::NAV_ACCESS.into())], named(binding))
        }
        Route::InstanceHistory => of_instance(history::subject(state, None), named("History")),
        Route::Tokens => top(named("Tokens")),
        Route::AppSettings => top(named("App settings")),
        Route::PluginPage { id } => Trail {
            section: state
                .desktop_plugins
                .get(id.script())
                .map(|script| script.name().to_owned()),
            above: Vec::new(),
            here: named(&state.tab_title(state.workspace.selected())),
        },
    }
}

fn breadcrumb_section_label(label: &str, theme: &UsineTheme) -> El {
    text(label.to_owned())
        .font(theme.kit.ty.ui)
        .color(theme.colors.text_muted)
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
