//! Pure client-side inline reference resolver porting `apps/web/src/lib/references/resolve.ts`.
//!
//! Respects `settings.web_pages`: loops resolve in both modes, while agents and workers resolve
//! only when [`ReferenceCatalog::shows_configuration`] is `true`.

use std::collections::{HashMap, HashSet};

use crate::api::types::{
    BoardItemLink, BoardTaskView, ConfigurationView, DeskView, OverviewView, ProjectView,
    RunSummaryView, StallReasonView, StalledItemView, TurnSourceView, is_pr_kind,
    is_settled_item_state,
};
use crate::references::syntax::RawReference;

/// Contextual scope where Markdown text is rendered.
#[derive(Clone, Copy, Debug, Default)]
pub struct ReferenceScope<'a> {
    pub project: Option<&'a str>,
    pub repository: Option<&'a str>,
    pub sources: &'a [TurnSourceView],
}

/// Snapshot of already-loaded application state used to resolve references without extra fetches.
#[derive(Clone, Copy, Debug)]
pub struct ReferenceCatalog<'a> {
    pub overview: Option<&'a OverviewView>,
    pub projects: &'a HashMap<String, ProjectView>,
    /// Complete `/api/views/projects/:project` views when cached (preferred over board projections
    /// so settled/folded tasks and labels resolve reliably).
    pub projects_full: Option<&'a HashMap<String, ProjectView>>,
    pub desk: Option<&'a DeskView>,
    pub configuration: Option<&'a ConfigurationView>,
    /// Whether configuration pages (agents and workers) are shown (`web_pages == "all"`).
    pub shows_configuration: bool,
}

/// A resolved task/item chip linked to its task page in the owning project.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedTaskRef {
    pub project_id: String,
    pub repository: String,
    pub item_key: String,
    pub number: u64,
    pub kind: String,
    pub state: String,
    pub title: String,
    pub url: String,
    pub status_state: Option<String>,
    pub status_words: Option<String>,
    pub linked_done_pr: Option<u64>,
}

/// A resolved run chip (or run page link when the board no longer holds an older closed run).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedRunRef {
    pub run_id: String,
    pub loop_name: Option<String>,
    pub state: Option<String>,
    pub project_id: Option<String>,
}

/// A resolved repository label badge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedLabelRef {
    pub name: String,
    pub color_hex: Option<String>,
}

/// A resolved loop reference in essential mode (agents and workers are intentionally excluded).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedLoopRef {
    pub project_id: String,
    pub name: String,
}

/// A resolved commit-pinned source line link on GitHub.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedSourceRef {
    pub display: String,
    pub url: String,
}

/// A fallback GitHub issue/PR link for a task number absent from the board in an unambiguous repo.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedExternalIssueRef {
    pub display: String,
    pub url: String,
}

/// What a [`RawReference`] opens when resolved against [`ReferenceScope`] and [`ReferenceCatalog`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolvedReference {
    Task(ResolvedTaskRef),
    Run(ResolvedRunRef),
    Label(ResolvedLabelRef),
    Loop(ResolvedLoopRef),
    Agent(String),
    Worker(String),
    Source(ResolvedSourceRef),
    ExternalIssue(ResolvedExternalIssueRef),
}

/// Resolves `raw` in strict priority order matching `apps/web/src/lib/references/resolve.ts`:
///
/// 1. `Source` -> commit-pinned GitHub blob link under `scope.sources`.
/// 2. `Name` -> configuration lookup (`Loop`, plus `Agent` and `Worker` when `shows_configuration`).
/// 3. Board lookup -> `Task`, `Run`, `Label`, or unambiguous run ID prefix.
/// 4. Fallback `ExternalIssue` when a task number is absent from the board in an unambiguous repo.
pub fn resolve_reference(
    raw: &RawReference,
    scope: ReferenceScope<'_>,
    catalog: ReferenceCatalog<'_>,
) -> Option<ResolvedReference> {
    if let RawReference::Source {
        path,
        start_line,
        end_line,
    } = raw
    {
        return resolve_source(path, *start_line, *end_line, scope.sources);
    }

    if let RawReference::Name { value } = raw {
        if let Some(cfg) = catalog.configuration {
            if cfg.loops.iter().any(|lp| lp.name == *value) {
                return Some(ResolvedReference::Loop(build_loop_ref(
                    value,
                    scope.project,
                    Some(cfg),
                    catalog.overview,
                )));
            }
            if cfg.agents.iter().any(|agent| agent.name == *value) {
                return catalog
                    .shows_configuration
                    .then(|| ResolvedReference::Agent(value.clone()));
            }
            if cfg.workers.iter().any(|worker| worker.name == *value) {
                return catalog
                    .shows_configuration
                    .then(|| ResolvedReference::Worker(value.clone()));
            }
        } else if let Some(ov) = catalog.overview
            && ov.loops().iter().any(|lp| lp.name == *value)
        {
            return Some(ResolvedReference::Loop(build_loop_ref(
                value,
                scope.project,
                None,
                Some(ov),
            )));
        }
    }

    let board = resolve_board(raw, scope, catalog)?;
    let pid = board.project_id().into_owned();

    match raw {
        RawReference::Source { .. } => None,
        RawReference::Task { repository, number } => resolve_task(
            &pid,
            repository.as_deref(),
            *number,
            scope,
            board,
            catalog.desk,
        ),
        RawReference::Run { id } => {
            if let Some(run) = find_board_run(board, id) {
                Some(ResolvedReference::Run(ResolvedRunRef {
                    run_id: run.id.clone(),
                    loop_name: Some(run.loop_name.clone()),
                    state: Some(run.state.as_str().to_owned()),
                    project_id: Some(pid),
                }))
            } else {
                Some(ResolvedReference::Run(ResolvedRunRef {
                    run_id: id.clone(),
                    loop_name: None,
                    state: None,
                    project_id: Some(pid),
                }))
            }
        }
        RawReference::Name { value } => {
            if let Some(label) = board
                .labels
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .find(|candidate| candidate.name == *value)
            {
                return Some(ResolvedReference::Label(ResolvedLabelRef {
                    name: label.name.clone(),
                    color_hex: label.color.clone(),
                }));
            }
            if let Some(run) = find_board_run_or_prefix(board, value) {
                return Some(ResolvedReference::Run(ResolvedRunRef {
                    run_id: run.id.clone(),
                    loop_name: Some(run.loop_name.clone()),
                    state: Some(run.state.as_str().to_owned()),
                    project_id: Some(pid),
                }));
            }
            None
        }
    }
}

fn build_loop_ref(
    name: &str,
    scope_project: Option<&str>,
    cfg: Option<&ConfigurationView>,
    overview: Option<&OverviewView>,
) -> ResolvedLoopRef {
    let project_id = if let Some((prefix, _)) = name.split_once('/') {
        prefix.to_owned()
    } else if let Some(scoped) = scope_project {
        scoped.to_owned()
    } else if let Some(first_cfg) = cfg.and_then(|c| c.projects.first()) {
        first_cfg.id.clone()
    } else if let Some(first_ov) = overview.and_then(|ov| ov.projects().first()) {
        first_ov.project_id().into_owned()
    } else {
        String::new()
    };
    ResolvedLoopRef {
        project_id,
        name: name.to_owned(),
    }
}

fn same_repository(left: &str, right: &str) -> bool {
    left.eq_ignore_ascii_case(right)
}

fn project_has_repository(project: &ProjectView, repository: &str) -> bool {
    same_repository(&project.repository, repository)
        || project
            .repositories
            .iter()
            .any(|member| same_repository(member, repository))
}

fn resolve_board<'a>(
    raw: &RawReference,
    scope: ReferenceScope<'_>,
    catalog: ReferenceCatalog<'a>,
) -> Option<&'a ProjectView> {
    let target_project_id: String = match raw {
        RawReference::Source { .. } => return None,
        RawReference::Task {
            repository: Some(repo),
            ..
        } => {
            if let Some(proj) = catalog
                .projects_full
                .and_then(|full| full.values().find(|p| project_has_repository(p, repo)))
            {
                return Some(proj);
            }
            if let Some(proj) = catalog
                .projects
                .values()
                .find(|p| project_has_repository(p, repo))
            {
                return Some(proj);
            }
            let ov_proj = catalog
                .overview?
                .projects()
                .iter()
                .find(|p| project_has_repository(p, repo))?;
            ov_proj.project_id().into_owned()
        }
        _ => scope.project?.to_owned(),
    };

    if let Some(cached) = catalog
        .projects_full
        .and_then(|full| full.get(&target_project_id))
    {
        return Some(cached);
    }
    if let Some(cached) = catalog.projects.get(&target_project_id) {
        return Some(cached);
    }
    catalog
        .overview?
        .projects()
        .iter()
        .find(|p| p.project_id().as_ref() == target_project_id.as_str())
}

fn board_tasks(board: &ProjectView) -> impl Iterator<Item = &BoardTaskView> {
    board
        .board
        .lanes
        .iter()
        .flat_map(|lane| lane.items().iter())
}

fn board_repositories(board: &ProjectView) -> Vec<&str> {
    if board.repositories.is_empty() {
        vec![board.repository.as_str()]
    } else {
        board.repositories.iter().map(String::as_str).collect()
    }
}

fn resolve_task(
    project_id: &str,
    repository: Option<&str>,
    number: u64,
    scope: ReferenceScope<'_>,
    board: &ProjectView,
    desk: Option<&DeskView>,
) -> Option<ResolvedReference> {
    let within = repository.or(scope.repository);
    let mut matches: Vec<(&BoardTaskView, Option<&BoardItemLink>)> = Vec::new();
    let mut seen_tasks: HashSet<(&str, &str)> = HashSet::new();

    for task in board_tasks(board) {
        if let Some(repo_filter) = within
            && !same_repository(&task.repository, repo_filter)
        {
            continue;
        }
        if let Some(item) = task.items.iter().find(|member| member.number == number) {
            if seen_tasks.insert((task.repository.as_str(), task.item_key.as_str())) {
                matches.push((task, Some(item)));
            }
        } else if task.items.is_empty()
            && task.number == number
            && seen_tasks.insert((task.repository.as_str(), task.item_key.as_str()))
        {
            matches.push((task, None));
        }
    }

    if matches.len() > 1 {
        return None;
    }
    if let Some((task, item)) = matches.into_iter().next() {
        return Some(ResolvedReference::Task(build_resolved_task(
            project_id, task, item, desk,
        )));
    }

    let repositories = board_repositories(board);
    let target_repo = match within {
        None => (repositories.len() == 1).then_some(repositories[0]),
        Some(filter) => repositories
            .into_iter()
            .find(|member| same_repository(member, filter)),
    }?;

    let display = match repository {
        Some(_) => format!("{target_repo}#{number}"),
        None => format!("#{number}"),
    };
    Some(ResolvedReference::ExternalIssue(ResolvedExternalIssueRef {
        display,
        url: format!("https://github.com/{target_repo}/issues/{number}"),
    }))
}

fn build_resolved_task(
    project_id: &str,
    task: &BoardTaskView,
    item: Option<&BoardItemLink>,
    desk: Option<&DeskView>,
) -> ResolvedTaskRef {
    let (item_key, number, kind, state, title, url) = match item {
        Some(member) => (
            member.item_key.clone(),
            member.number,
            member.kind.clone(),
            member.state.clone(),
            member.title.clone(),
            member.url.clone(),
        ),
        None => (
            task.item_key.clone(),
            task.number,
            task.kind.clone(),
            task.state.clone(),
            task.title.clone(),
            task.url.clone(),
        ),
    };

    let (status_state, status_words) = match compute_task_status_line(task, desk) {
        Some((st, words)) => (Some(st), Some(words)),
        None => (None, None),
    };

    let linked_done_pr = if status_state.as_deref() == Some("Done") && number != task.number {
        if is_pr_kind(&task.kind) {
            Some(task.number)
        } else {
            task.pull_request
                .as_ref()
                .map(|pr| pr.number)
                .filter(|&pr_num| pr_num != number)
        }
    } else {
        None
    };

    ResolvedTaskRef {
        project_id: project_id.to_owned(),
        repository: task.repository.clone(),
        item_key,
        number,
        kind,
        state,
        title,
        url,
        status_state,
        status_words,
        linked_done_pr,
    }
}

fn compute_task_status_line(
    task: &BoardTaskView,
    desk: Option<&DeskView>,
) -> Option<(String, String)> {
    let runs = task.board_task_runs();
    let last = runs.last().copied()?;
    let stalled: &[StalledItemView] = desk.map_or(&[], |d| d.not_moving.as_slice());

    if let Some(run) = newest_in(&runs, &["Running"]) {
        return Some(("Running".to_owned(), format!("Running {}", run.loop_name)));
    }
    if newest_in(&runs, &["AwaitingCi"]).is_some() {
        return Some(("AwaitingCi".to_owned(), "Waiting for checks".to_owned()));
    }
    if newest_in(&runs, &["Waiting"]).is_some() {
        return Some(("Waiting".to_owned(), "Waiting for approval".to_owned()));
    }
    if let Some(queued) = newest_in(&runs, &["Pending", "Queued"]) {
        if let Some(own) = stalled
            .iter()
            .find(|s| s.run_id() == Some(queued.id.as_str()))
        {
            return Some(format_stall_status(own, last));
        }
        return Some((queued.state.as_str().to_owned(), queued.state.label_text()));
    }
    if is_settled_item_state(&task.state) {
        return Some(("Done".to_owned(), "Done".to_owned()));
    }
    let stalls = task_stalls(stalled, task);
    if let Some(&open) = stalls.iter().find(|s| keeps_in_flight(s)) {
        return Some(format_stall_status(open, last));
    }
    if let Some(&idle) = stalls.first() {
        return Some(format_stall_status(idle, last));
    }
    if task.needs_you {
        return Some(("needs-you".to_owned(), "Needs attention".to_owned()));
    }
    let words = if last.state == "HandedOff" {
        "Handed off".to_owned()
    } else {
        last.state.label_text()
    };
    Some((last.state.as_str().to_owned(), words))
}

fn newest_in<'a>(runs: &[&'a RunSummaryView], states: &[&str]) -> Option<&'a RunSummaryView> {
    runs.iter()
        .rev()
        .copied()
        .find(|r| states.contains(&r.state.as_str()))
}

fn task_stalls<'a>(
    stalled: &'a [StalledItemView],
    task: &BoardTaskView,
) -> Vec<&'a StalledItemView> {
    if task.items.is_empty() {
        return stalled
            .iter()
            .filter(|s| s.item.item_key == task.item_key)
            .collect();
    }
    let keys: HashSet<&str> = task.items.iter().map(|m| m.item_key.as_str()).collect();
    stalled
        .iter()
        .filter(|s| keys.contains(s.item.item_key.as_str()))
        .collect()
}

fn keeps_in_flight(stall: &StalledItemView) -> bool {
    match &stall.reason {
        StallReasonView::AwaitingApproval { .. }
        | StallReasonView::WaitingForStop { .. }
        | StallReasonView::BehindRun { .. }
        | StallReasonView::QueuedForWorker { .. }
        | StallReasonView::WaitingForUpgrade { .. }
        | StallReasonView::SuppressedForOperator { .. }
        | StallReasonView::ConfigurationHeld { .. }
        | StallReasonView::CycleBudgetUsedUp { .. } => true,
        StallReasonView::RunFailed { run, .. } => run.failure_unresolved,
        StallReasonView::ClosedUnchanged { .. }
        | StallReasonView::LoopPaused
        | StallReasonView::AwaitingPoll
        | StallReasonView::Unknown => false,
    }
}

fn stall_tone(stall: &StalledItemView) -> &str {
    match &stall.reason {
        StallReasonView::AwaitingApproval { .. } | StallReasonView::WaitingForUpgrade { .. } => {
            "Waiting"
        }
        StallReasonView::SuppressedForOperator { .. }
        | StallReasonView::ConfigurationHeld { .. }
        | StallReasonView::CycleBudgetUsedUp { .. } => "needs-you",
        StallReasonView::RunFailed { .. } => "Failed",
        StallReasonView::ClosedUnchanged { run }
        | StallReasonView::WaitingForStop { run, .. }
        | StallReasonView::QueuedForWorker { run, .. } => run.state.as_str(),
        StallReasonView::LoopPaused => "paused",
        StallReasonView::BehindRun { .. }
        | StallReasonView::AwaitingPoll
        | StallReasonView::Unknown => "Pending",
    }
}

fn format_stall_status(stall: &StalledItemView, last: &RunSummaryView) -> (String, String) {
    let tone = stall_tone(stall).to_owned();
    let sentence = stall.stall_sentence(None);
    let words = if last.loop_name != stall.loop_name
        && !matches!(stall.reason, StallReasonView::LoopPaused)
    {
        format!("{} {sentence}", stall.loop_name)
    } else {
        sentence
    };
    (tone, words)
}

fn find_board_run<'a>(board: &'a ProjectView, id: &str) -> Option<&'a RunSummaryView> {
    if let Some(runs) = board.runs.as_deref()
        && let Some(found) = runs.iter().find(|r| r.id == id)
    {
        return Some(found);
    }
    for task in board_tasks(board) {
        if let Some(found) = task.board_task_runs().into_iter().find(|r| r.id == id) {
            return Some(found);
        }
    }
    None
}

fn find_board_run_or_prefix<'a>(
    board: &'a ProjectView,
    candidate: &str,
) -> Option<&'a RunSummaryView> {
    if let Some(exact) = find_board_run(board, candidate) {
        return Some(exact);
    }
    if candidate.len() < 4
        || !candidate
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return None;
    }

    let mut matched: Option<&'a RunSummaryView> = None;
    let mut inspect = |run: &'a RunSummaryView| -> bool {
        if !run.id.starts_with(candidate) {
            return true;
        }
        match matched {
            None => {
                matched = Some(run);
                true
            }
            Some(prev) if prev.id == run.id => true,
            Some(_) => {
                matched = None;
                false
            }
        }
    };

    if let Some(runs) = board.runs.as_deref() {
        for run in runs {
            if !inspect(run) {
                return None;
            }
        }
    }
    for task in board_tasks(board) {
        for run in task.board_task_runs() {
            if !inspect(run) {
                return None;
            }
        }
    }
    matched
}

fn path_in_repository<'a>(repository: &str, path: &'a str) -> Option<&'a str> {
    let stripped = path.strip_prefix("./").unwrap_or(path);
    let prefix = format!("{}/", repository.to_ascii_lowercase());
    let lower = stripped.to_ascii_lowercase();

    let file = if lower.starts_with(&prefix) {
        &stripped[prefix.len()..]
    } else {
        let needle = format!("/{prefix}");
        let pos = lower.find(&needle)?;
        &stripped[pos + needle.len()..]
    };

    if file.is_empty() {
        return None;
    }
    let valid = file
        .split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..");
    valid.then_some(file)
}

fn resolve_source(
    path: &str,
    start_line: u64,
    end_line: Option<u64>,
    sources: &[TurnSourceView],
) -> Option<ResolvedReference> {
    for source in sources {
        let Some(file) = path_in_repository(&source.repository, path) else {
            continue;
        };
        let encoded = file
            .split('/')
            .map(percent_encode_segment)
            .collect::<Vec<_>>()
            .join("/");
        let (lines_anchor, display_lines) = match end_line {
            Some(end) if end > start_line => (
                format!("L{start_line}-L{end}"),
                format!("{start_line}-{end}"),
            ),
            _ => (format!("L{start_line}"), start_line.to_string()),
        };
        return Some(ResolvedReference::Source(ResolvedSourceRef {
            display: format!("{file}:{display_lines}"),
            url: format!(
                "https://github.com/{}/blob/{}/{encoded}#{lines_anchor}",
                source.repository, source.revision
            ),
        }));
    }
    None
}

fn percent_encode_segment(segment: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push(char::from(HEX[(byte >> 4) as usize]));
            out.push(char::from(HEX[(byte & 0x0F) as usize]));
        }
    }
    out
}
