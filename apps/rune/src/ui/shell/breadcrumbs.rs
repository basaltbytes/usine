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

const LINK_PADDING: f32 = 4.0;

/// How far the trail draws its first entry from its own left edge. A project is a link.
pub(super) fn inset(route: &Route) -> f32 {
    if route.active_project().is_some() || matches!(route, Route::RunDetail { .. }) {
        LINK_PADDING
    } else {
        0.0
    }
}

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
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(page.clone(), tx);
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
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| s.copy_run_id(&copies, CONTROL, tx))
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

/// Whether the page shows its path under the tabs. The path of the others is one entry without a
/// link, which the title below says too. The kind of page decides, so that the row doesn't come and go while a
/// title loads.
pub(super) fn shows_path(route: &Route) -> bool {
    !matches!(
        route,
        Route::Overview | Route::Board { .. } | Route::Setup | Route::NewProject | Route::Tokens
    )
}

pub(super) fn build_breadcrumbs(state: &AppState, theme: &UsineTheme) -> El {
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
                    ids::NAV_TASKS.on(project),
                    state,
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
                let target_project =
                    effective_project.unwrap_or_else(|| repository_project_slug(&task.repository));
                let task_label = format_item_crumb_label(&task.kind, task.number);
                lead = lead
                    .child(
                        breadcrumb_link(
                            task_label,
                            task_target(&target_project, &task.repository, task.number),
                            state,
                        )
                        .key("breadcrumb-run-task"),
                    )
                    .child(breadcrumb_sep(theme));
            }
            run_crumb(run_id, state)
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
        Route::Conversations => {
            let title = match state.page_conversation() {
                Some(id) => state.conversation_title(id),
                None => Some("New conversation"),
            };
            if title.is_some() {
                lead = lead
                    .child(breadcrumb_section_label("Conversations", theme))
                    .child(breadcrumb_sep(theme));
            }
            text(title.unwrap_or("Conversations").to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
        }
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
                    ids::NAV_PROJECT_SETTINGS.on(project),
                    state,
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
                    ids::NAV_PROJECT_ACCESS.on(project),
                    state,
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
                .child(breadcrumb_sep(theme))
                .children(history::subject(state, Some(project)));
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
                .child(breadcrumb_link("Agents".to_owned(), ids::NAV_AGENTS, state))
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
                    ids::NAV_WORKERS,
                    state,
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
                    ids::NAV_PLUGINS,
                    state,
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
        Route::NewInstanceRule | Route::InstanceRule { .. } => {
            lead = lead
                .child(breadcrumb_section_label("Instance", theme))
                .child(breadcrumb_sep(theme))
                .child(breadcrumb_link(
                    "Settings".to_owned(),
                    ids::NAV_SETTINGS,
                    state,
                ))
                .child(breadcrumb_sep(theme));
            let label = if let Route::InstanceRule { rule } = &state.route {
                rule.as_str()
            } else {
                "New supervisor rule"
            };
            text(label.to_owned())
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
                    ids::NAV_SETTINGS,
                    state,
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
                .child(breadcrumb_link("Access".to_owned(), ids::NAV_ACCESS, state))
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
                .child(breadcrumb_sep(theme))
                .children(history::subject(state, None));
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
