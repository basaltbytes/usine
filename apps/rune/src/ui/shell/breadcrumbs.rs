//! Top-bar breadcrumb trail and task/run breadcrumb label resolution for `ui::shell`.

use rune::{Cursor, El, MotionIntent, Span, Tx, icon, row, text};
use usine_rune_core::api::types::{FactoryOverview, is_pr_kind, repository_project_slug};

use crate::commands::{CommandCall, ids, task_target};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::repository_mark_with_pixels;
use crate::ui::{run::parts, task_detail};

/// A parent page in the trail. While its command can't run, it is plain text.
fn breadcrumb_parent(page: CommandCall, state: &AppState) -> El {
    let theme = &state.theme;
    let crumb = row().shrink().min_w(0.0).px(4.0).py(2.0);
    if !state.commands.can_run(&page, state) {
        return crumb;
    }
    crumb
        .role("button")
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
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
            .find(|i| i.number == number)
            .or_else(|| task_detail::header::origin_item(task))
    {
        return format_item_crumb_label(&item.kind, number);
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

fn conversation_title<'a>(state: &'a AppState, id: &str) -> Option<&'a str> {
    state
        .active_conversation
        .iter()
        .map(|active| &active.conversation)
        .chain(state.conversations.iter().map(|entry| &entry.conversation))
        .find(|conversation| conversation.id == id)
        .map(|conversation| conversation.title.as_str())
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
        Route::Conversations => {
            let title = match state.page_conversation() {
                Some(id) => conversation_title(state, id),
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
                .children(history_subject(state, Some(project)));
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
                .children(history_subject(state, None));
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

/// The trail of the page whose history is listed, while the list shows one entity. Without it,
/// opening the history of an agent would drop the agent from the trail.
fn history_subject(state: &AppState, project: Option<&str>) -> Vec<El> {
    let theme = &state.theme;
    let history = &state.history_ui;
    let name = history.identifier_filter.text.trim();
    let Some(kind) = history.kind_filter.as_deref().filter(|_| !name.is_empty()) else {
        return Vec::new();
    };
    let named = |name: &str| breadcrumb_section_label(name, theme);
    let (list, entity): (El, Option<El>) = match (kind, project) {
        ("agent", None) => (
            breadcrumb_link("Agents".to_owned(), ids::NAV_AGENTS, state),
            Some(breadcrumb_link(
                name.to_owned(),
                ids::AGENT_OPEN.on(name),
                state,
            )),
        ),
        ("worker", None) => (
            breadcrumb_link("Workers".to_owned(), ids::NAV_WORKERS, state),
            Some(breadcrumb_link(
                name.to_owned(),
                ids::WORKER_OPEN.on(name),
                state,
            )),
        ),
        ("plugin", None) => (
            breadcrumb_link("Plugins".to_owned(), ids::NAV_PLUGINS, state),
            Some(named(name)),
        ),
        ("settings", None) => (
            breadcrumb_link("Settings".to_owned(), ids::NAV_SETTINGS, state),
            None,
        ),
        ("rule" | "repository", None) => (
            breadcrumb_link("Settings".to_owned(), ids::NAV_SETTINGS, state),
            Some(named(name)),
        ),
        ("binding", None) => (
            breadcrumb_link("Access".to_owned(), ids::NAV_ACCESS, state),
            Some(named(name)),
        ),
        ("loop", Some(project)) => (
            breadcrumb_link("Loops".to_owned(), ids::NAV_LOOPS.on(project), state),
            Some(named(name)),
        ),
        ("project", Some(project)) => (
            breadcrumb_link(
                "Settings".to_owned(),
                ids::NAV_PROJECT_SETTINGS.on(project),
                state,
            ),
            None,
        ),
        ("repository", Some(project)) => (
            breadcrumb_link(
                "Settings".to_owned(),
                ids::NAV_PROJECT_SETTINGS.on(project),
                state,
            ),
            Some(named(name)),
        ),
        ("binding", Some(project)) => (
            breadcrumb_link(
                "Access".to_owned(),
                ids::NAV_PROJECT_ACCESS.on(project),
                state,
            ),
            Some(named(name)),
        ),
        _ => return Vec::new(),
    };
    let mut trail = vec![list, breadcrumb_sep(theme)];
    if let Some(entity) = entity {
        trail.extend([entity, breadcrumb_sep(theme)]);
    }
    trail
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
