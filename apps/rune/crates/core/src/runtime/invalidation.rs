//! Selective SSE invalidation planner mapping [`ChangeNotice`] targets to active view refreshes.

use super::refresh::RefreshSlot;
use crate::api::types::{ChangeNotice, ChangeTarget};
use crate::commands::{ConfigSection, TaskKey};
use crate::runtime::fetch::ActiveView;

/// Reads invalidated by a write or coalesced [`ChangeNotice`] frames.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RefreshPlan {
    pub session: bool,
    pub overview: bool,
    pub overview_shell: bool,
    pub attention: bool,
    pub desk: bool,
    pub statistics: bool,
    pub run_statistics: bool,
    pub project: bool,
    pub unfolded_lanes: bool,
    pub task: bool,
    pub task_review: bool,
    pub run_tail: bool,
    pub run_github_changes: bool,
    pub configuration: bool,
    pub capabilities: bool,
    pub agents: bool,
    pub flow_project: bool,
    pub workers: bool,
    pub tokens: bool,
    pub members: bool,
    pub upgrade: bool,
    pub config_revisions: bool,
    pub computers: bool,
    pub conversation_status: bool,
    pub conversations: bool,
    pub unread: bool,
    pub active_conversation: bool,
    pub supervisor_grants: bool,
    pub supervisor_actions: bool,
    pub setup: bool,
    pub providers: bool,
    pub plugins: bool,
    pub plugin_operations: bool,
    pub github_identity: bool,
}

impl RefreshPlan {
    /// Merges another [`RefreshPlan`] into `self` by OR-ing every requested read flag.
    pub(crate) fn merge(&mut self, other: Self) {
        self.session |= other.session;
        self.overview |= other.overview;
        self.overview_shell |= other.overview_shell;
        self.attention |= other.attention;
        self.desk |= other.desk;
        self.statistics |= other.statistics;
        self.run_statistics |= other.run_statistics;
        self.project |= other.project;
        self.unfolded_lanes |= other.unfolded_lanes;
        self.task |= other.task;
        self.task_review |= other.task_review;
        self.run_tail |= other.run_tail;
        self.run_github_changes |= other.run_github_changes;
        self.configuration |= other.configuration;
        self.capabilities |= other.capabilities;
        self.agents |= other.agents;
        self.flow_project |= other.flow_project;
        self.workers |= other.workers;
        self.tokens |= other.tokens;
        self.members |= other.members;
        self.upgrade |= other.upgrade;
        self.config_revisions |= other.config_revisions;
        self.computers |= other.computers;
        self.conversation_status |= other.conversation_status;
        self.conversations |= other.conversations;
        self.unread |= other.unread;
        self.active_conversation |= other.active_conversation;
        self.supervisor_grants |= other.supervisor_grants;
        self.supervisor_actions |= other.supervisor_actions;
        self.setup |= other.setup;
        self.providers |= other.providers;
        self.plugins |= other.plugins;
        self.plugin_operations |= other.plugin_operations;
        self.github_identity |= other.github_identity;
    }

    /// Returns `true` when no read is scheduled in this plan.
    pub(crate) fn is_empty(&self) -> bool {
        !(self.session
            || self.overview
            || self.overview_shell
            || self.attention
            || self.desk
            || self.statistics
            || self.run_statistics
            || self.project
            || self.unfolded_lanes
            || self.task
            || self.task_review
            || self.run_tail
            || self.run_github_changes
            || self.configuration
            || self.capabilities
            || self.agents
            || self.flow_project
            || self.workers
            || self.tokens
            || self.members
            || self.upgrade
            || self.config_revisions
            || self.computers
            || self.conversation_status
            || self.conversations
            || self.unread
            || self.active_conversation
            || self.supervisor_grants
            || self.supervisor_actions
            || self.setup
            || self.providers
            || self.plugins
            || self.plugin_operations
            || self.github_identity)
    }

    pub(crate) fn all_active(view: &ActiveView) -> Self {
        let has_unfolded = view.board_or_tasks_open
            && !view.project_full
            && view
                .project
                .as_deref()
                .is_some_and(|project| view.has_unfolded_lanes_for(project));
        Self {
            session: true,
            overview: true,
            overview_shell: false,
            attention: true,
            desk: true,
            statistics: (view.overview_open
                || matches!(view.config_section, Some(ConfigSection::Configuration)))
                && view.statistics_active,
            run_statistics: view.overview_open && view.run_statistics_active,
            project: (view.board_or_tasks_open || view.task.is_some()) && view.project.is_some(),
            unfolded_lanes: has_unfolded,
            task: view.task.is_some(),
            task_review: view.task_review.is_some(),
            run_tail: view.run_id.is_some(),
            run_github_changes: view.run_id.is_some(),
            configuration: view.loops_open || view.is_configuration_active(),
            capabilities: true,
            agents: true,
            flow_project: view.loops_open && view.project.is_some(),
            workers: view.is_workers_active(),
            tokens: view.is_tokens_active(),
            members: view.is_members_active(),
            upgrade: view.is_upgrades_active(),
            config_revisions: view.is_history_active(),
            computers: true,
            conversation_status: true,
            conversations: true,
            unread: true,
            active_conversation: view.conversation_id.is_some(),
            supervisor_grants: view.is_supervisor_permissions_active(),
            supervisor_actions: view.is_supervisor_permissions_active(),
            setup: view.setup_open,
            providers: view.is_providers_active(),
            plugins: view.is_configuration_active(),
            plugin_operations: view.is_tokens_active(),
            github_identity: view.is_members_active(),
        }
    }
}

impl RefreshPlan {
    pub(super) fn covers(&self, slot: &RefreshSlot) -> bool {
        use RefreshSlot::*;
        match slot {
            Session => self.session,
            Overview => self.overview || self.overview_shell,
            Attention => self.attention || self.overview,
            Desk => self.desk,
            Statistics => self.statistics,
            RunStatistics => self.run_statistics,
            Project(_) => self.project,
            UnfoldedLane(..) => self.unfolded_lanes,
            Task(_) => self.task,
            TaskReview(_) => self.task_review,
            Run(_) => self.run_tail,
            RunGitHubChanges(_) => self.run_github_changes,
            Configuration => self.configuration || self.flow_project,
            FlowProject(_) => self.flow_project,
            Capabilities => self.capabilities,
            Plugins => self.plugins,
            PluginOperations => self.plugin_operations,
            Agents => self.agents,
            Workers => self.workers,
            Upgrade => self.upgrade,
            ConfigRevisions => self.config_revisions,
            Computers => self.computers,
            ConversationStatus => self.conversation_status,
            Conversations => self.conversations,
            UnreadConversations => self.unread,
            ActiveConversation => self.active_conversation,
            SupervisorGrants => self.supervisor_grants,
            SupervisorActions => self.supervisor_actions,
            Setup => self.setup,
            Providers => self.providers,
            Members => self.members,
            GitHubIdentity => self.github_identity,
            Tokens => self.tokens,
            ConfigRepositories
            | RepoLabels(_)
            | TaskItem { .. }
            | TaskPrItem { .. }
            | MergeCheck { .. } => false,
        }
    }
}

/// Match target IDs before filtering by route. An unknown target requires a full refresh.
fn changed_reads(
    target: &ChangeTarget,
    project: Option<&str>,
    task: Option<&TaskKey>,
    run: Option<&str>,
    conversation: Option<&str>,
    review: Option<&crate::runtime::fetch::TaskReviewRead>,
) -> Option<RefreshPlan> {
    let matches_id =
        |key: Option<&str>| key.is_some_and(|id| target.id.is_empty() || target.id == id);
    let mut plan = RefreshPlan::default();
    match target.kind.as_str() {
        "navigation" => {
            plan.overview_shell = true;
            plan.setup = true;
            plan.providers = true;
        }
        "configuration" => {
            plan.session = true;
            plan.overview_shell = true;
            plan.attention = true;
            plan.project = true;
            plan.unfolded_lanes = true;
            plan.run_tail = true;
            plan.capabilities = true;
            plan.agents = true;
            plan.configuration = true;
            plan.flow_project = true;
            plan.workers = true;
            plan.upgrade = true;
            plan.config_revisions = true;
            plan.conversation_status = true;
            plan.setup = true;
            plan.providers = true;
            plan.plugins = true;
        }
        "attention" => {
            plan.attention = true;
            plan.plugins = true;
        }
        "worker" => {
            plan.desk = true;
            plan.configuration = true;
            plan.workers = true;
        }
        "activity" => {
            plan.desk = true;
            plan.statistics = true;
            plan.run_statistics = true;
        }
        "project" => {
            plan.project = matches_id(project);
            plan.unfolded_lanes = plan.project;
        }
        "item" => {
            plan.task = task.is_some_and(|task| {
                (target.repository.is_none() && target.id.is_empty())
                    || item_target_matches_repository(target, &task.repository)
            });
        }
        "run" => {
            plan.run_tail = matches_id(run);
            plan.run_github_changes = plan.run_tail;
            plan.statistics = true;
            plan.run_statistics = true;
        }
        // The server also emits a run target for changed attempts.
        "attempt" => {}
        // No view shows the activity log.
        "activity-entry" => {}
        "conversation" => {
            plan.conversations = true;
            plan.unread = true;
            plan.active_conversation = matches_id(conversation);
            plan.task_review = review.is_some_and(|read| {
                read.conversation_id.is_none() || matches_id(read.conversation_id.as_deref())
            });
        }
        "computer" => plan.computers = true,
        "permission" => {
            plan.conversations = true;
            plan.unread = true;
            plan.active_conversation = true;
            plan.supervisor_grants = true;
            plan.supervisor_actions = true;
        }
        _ => return None,
    }
    Some(plan)
}

pub(super) fn invalidates_slot(target: &ChangeTarget, slot: &RefreshSlot) -> bool {
    let (project, task, run) = match slot {
        RefreshSlot::Project(id)
        | RefreshSlot::UnfoldedLane(id, _)
        | RefreshSlot::FlowProject(id) => (Some(id.as_str()), None, None),
        RefreshSlot::Task(key) => (None, Some(key), None),
        RefreshSlot::Run(id) | RefreshSlot::RunGitHubChanges(id) => (None, None, Some(id.as_str())),
        _ => (None, None, None),
    };
    changed_reads(target, project, task, run, None, None).is_none_or(|plan| plan.covers(slot))
}

/// Computes the minimal set of active-view refetches needed for `notice`.
pub(crate) fn plan_invalidation(notice: &ChangeNotice, view: &ActiveView) -> RefreshPlan {
    let active = RefreshPlan::all_active(view);
    if notice.reset {
        return active;
    }
    let mut plan = RefreshPlan::default();
    for target in &notice.changes {
        let Some(mut changed) = changed_reads(
            target,
            view.project.as_deref(),
            view.task.as_ref(),
            view.run_id.as_deref(),
            view.conversation_id.as_deref(),
            view.task_review.as_ref(),
        ) else {
            return active;
        };
        if target.kind == "worker" {
            changed.desk &= view.overview_open || view.board_or_tasks_open;
            changed.configuration &= view.is_configuration_active();
        }
        plan.merge(changed);
    }
    plan.project &= active.project;
    plan.unfolded_lanes &= active.unfolded_lanes;
    plan.run_tail &= active.run_tail;
    plan.configuration &= active.configuration;
    plan.flow_project &= active.flow_project;
    plan.workers &= active.workers;
    plan.upgrade &= active.upgrade;
    plan.config_revisions &= active.config_revisions;
    plan.setup &= active.setup;
    plan.providers &= active.providers;
    plan.plugins &= active.plugins;
    plan.statistics &= active.statistics;
    plan.run_statistics &= active.run_statistics;
    plan.active_conversation &= active.active_conversation;
    plan.supervisor_grants &= active.supervisor_grants;
    plan.supervisor_actions &= active.supervisor_actions;
    plan
}

/// Returns `true` when an SSE `"item"` target names an item in `repository` (case-insensitive).
///
/// Checks `target.repository` first (`#1659`), falling back to parsing `target.id` as a canonical
/// JSON tuple (`["github","owner/repo",123]`), `github:owner/repo#123`, or `owner/repo#123`.
pub(crate) fn item_target_matches_repository(target: &ChangeTarget, repository: &str) -> bool {
    if repository.trim().is_empty() {
        return false;
    }
    if let Some(target_repo) = target.repository.as_deref() {
        let trimmed_repo = target_repo.trim();
        return !trimmed_repo.is_empty() && trimmed_repo.eq_ignore_ascii_case(repository);
    }

    let trimmed = target.id.trim();
    if trimmed.is_empty() {
        return false;
    }

    if trimmed.starts_with('[') {
        let Ok((provider, repo, number)) = serde_json::from_str::<(String, String, u64)>(trimmed)
        else {
            return false;
        };
        return provider == "github"
            && number >= 1
            && is_owner_repo(&repo)
            && repo.eq_ignore_ascii_case(repository);
    }

    let without_prefix = trimmed.strip_prefix("github:").unwrap_or(trimmed);
    let Some((repo_part, num_part)) = without_prefix.rsplit_once('#') else {
        return false;
    };
    let Ok(number) = num_part.parse::<u64>() else {
        return false;
    };
    number >= 1 && is_owner_repo(repo_part) && repo_part.eq_ignore_ascii_case(repository)
}

fn is_owner_repo(value: &str) -> bool {
    let Some((owner, name)) = value.split_once('/') else {
        return false;
    };
    !owner.is_empty() && !name.is_empty() && !name.contains('/')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::types::ChangeTarget;
    use crate::commands::TaskKey;

    fn notice(kind: &str, id: &str) -> ChangeNotice {
        ChangeNotice {
            revision: 1,
            reset: false,
            changes: vec![ChangeTarget {
                kind: kind.to_owned(),
                id: id.to_owned(),
                repository: None,
            }],
        }
    }

    #[test]
    fn attention_notice_only_refreshes_lightweight_attention_endpoint() {
        let view = ActiveView {
            overview_open: true,
            board_or_tasks_open: true,
            project: Some("alpha".to_owned()),
            task: Some(TaskKey {
                repository: "org/repo".to_owned(),
                number: 10,
            }),
            run_id: Some("run-1".to_owned()),
            ..ActiveView::default()
        };

        let plan = plan_invalidation(&notice("attention", "instance"), &view);
        assert!(plan.attention);
        assert!(!plan.overview);
        assert!(!plan.desk);
        assert!(!plan.project);
        assert!(!plan.task);
        assert!(!plan.run_tail);
    }

    #[test]
    fn navigation_notice_uses_lightweight_overview_shell_not_full_overview() {
        let view = ActiveView {
            overview_open: true,
            setup_open: false,
            ..ActiveView::default()
        };

        let plan = plan_invalidation(&notice("navigation", "instance"), &view);
        assert!(plan.overview_shell);
        assert!(!plan.overview);
        assert!(!plan.attention);
        assert!(!plan.desk);
        assert!(!plan.setup);

        let on_setup = ActiveView {
            overview_open: false,
            setup_open: true,
            ..ActiveView::default()
        };
        let setup_plan = plan_invalidation(&notice("navigation", "instance"), &on_setup);
        assert!(setup_plan.overview_shell);
        assert!(!setup_plan.overview);
        assert!(setup_plan.setup);
    }

    #[test]
    fn run_notices_target_matching_run_and_attempt_notices_invalidate_nothing() {
        let view = ActiveView {
            overview_open: false,
            board_or_tasks_open: true,
            project: Some("alpha".to_owned()),
            task: Some(TaskKey {
                repository: "org/repo".to_owned(),
                number: 10,
            }),
            run_id: Some("run-1".to_owned()),
            run_last_seq: Some(42),
            ..ActiveView::default()
        };

        let matching = plan_invalidation(&notice("run", "run-1"), &view);
        assert!(matching.run_tail);
        assert!(matching.run_github_changes);
        assert!(!matching.overview);
        assert!(!matching.overview_shell);
        assert!(!matching.attention);
        assert!(!matching.desk);
        assert!(!matching.project);
        assert!(!matching.unfolded_lanes);
        assert!(!matching.task);
        assert!(!matching.conversations);

        let other = plan_invalidation(&notice("run", "run-other"), &view);
        assert!(other.is_empty());

        // Matching apps/web/src/lib/changes.test.ts:85: `"attempt"` invalidates nothing.
        let attempt = plan_invalidation(&notice("attempt", "att-9"), &view);
        assert!(attempt.is_empty());
        let entry = plan_invalidation(&notice("activity-entry", "12"), &view);
        assert!(entry.is_empty());

        let no_run = ActiveView {
            run_id: None,
            ..view
        };
        assert!(plan_invalidation(&notice("attempt", "att-9"), &no_run).is_empty());
    }

    #[test]
    fn worker_is_scoped_while_activity_refreshes_desk_across_all_routes() {
        let on_overview = ActiveView {
            overview_open: true,
            board_or_tasks_open: false,
            ..ActiveView::default()
        };
        for kind in ["worker", "activity"] {
            let plan = plan_invalidation(&notice(kind, "instance"), &on_overview);
            assert!(plan.desk, "{kind} must refresh desk on Overview");
            assert!(!plan.overview, "{kind} must never refetch full overview");
            assert!(!plan.overview_shell);
            assert!(!plan.attention);
        }

        let on_board = ActiveView {
            overview_open: false,
            board_or_tasks_open: true,
            project: Some("alpha".to_owned()),
            ..ActiveView::default()
        };
        for kind in ["worker", "activity"] {
            let plan = plan_invalidation(&notice(kind, "instance"), &on_board);
            assert!(plan.desk, "{kind} must refresh desk on Board/Tasks");
            assert!(!plan.overview);
            assert!(!plan.overview_shell);
            assert!(!plan.project);
        }

        let off_desk_routes = [
            ActiveView {
                overview_open: false,
                board_or_tasks_open: false,
                loops_open: true,
                ..ActiveView::default()
            },
            ActiveView {
                overview_open: false,
                board_or_tasks_open: false,
                run_id: Some("run-1".to_owned()),
                ..ActiveView::default()
            },
            ActiveView {
                overview_open: false,
                board_or_tasks_open: false,
                task: Some(TaskKey {
                    repository: "org/repo".to_owned(),
                    number: 12,
                }),
                ..ActiveView::default()
            },
            ActiveView {
                overview_open: false,
                board_or_tasks_open: false,
                conversations_open: true,
                ..ActiveView::default()
            },
            ActiveView {
                overview_open: false,
                board_or_tasks_open: false,
                setup_open: true,
                ..ActiveView::default()
            },
        ];
        for view in &off_desk_routes {
            assert!(
                plan_invalidation(&notice("worker", "instance"), view).is_empty(),
                "worker must not refresh desk away from Overview/Board/Tasks"
            );
            let act_plan = plan_invalidation(&notice("activity", "instance"), view);
            assert!(
                act_plan.desk,
                "activity must refresh desk on every route so sidebar running count stays live"
            );
            assert!(!act_plan.overview);
            assert!(!act_plan.overview_shell);
        }
    }

    #[test]
    fn project_notice_refreshes_matching_board_and_task_detail_never_overview() {
        let mut on_board = ActiveView {
            overview_open: false,
            board_or_tasks_open: true,
            project: Some("alpha".to_owned()),
            conversation_id: Some("conv-7".to_owned()),
            conversations_open: true,
            ..ActiveView::default()
        };
        on_board
            .unfolded_lanes
            .insert(("alpha".to_owned(), "closed".to_owned()));

        let matching = plan_invalidation(&notice("project", "alpha"), &on_board);
        assert!(matching.project);
        assert!(matching.unfolded_lanes);
        assert!(!matching.overview);
        assert!(!matching.overview_shell);
        assert!(!matching.desk);

        let other_project = plan_invalidation(&notice("project", "beta"), &on_board);
        assert!(other_project.is_empty());

        // Project notice while viewing TaskDetail refreshes project lanes (without unfolded_lanes).
        let mut on_task = ActiveView {
            overview_open: false,
            board_or_tasks_open: false,
            project: Some("alpha".to_owned()),
            task: Some(TaskKey {
                repository: "org/repo".to_owned(),
                number: 1,
            }),
            ..ActiveView::default()
        };
        on_task
            .unfolded_lanes
            .insert(("alpha".to_owned(), "closed".to_owned()));
        let task_proj_plan = plan_invalidation(&notice("project", "alpha"), &on_task);
        assert!(task_proj_plan.project);
        assert!(!task_proj_plan.unfolded_lanes);
        assert!(!task_proj_plan.overview);
        assert!(!task_proj_plan.overview_shell);
        assert!(!task_proj_plan.desk);
        assert!(plan_invalidation(&notice("project", "beta"), &on_task).is_empty());

        let conv = plan_invalidation(&notice("conversation", "conv-7"), &on_board);
        assert!(conv.conversations);
        assert!(conv.active_conversation);
        assert!(!conv.overview);
        assert!(!conv.desk);
    }

    #[test]
    fn item_notice_scopes_task_refresh_by_case_insensitive_repository() {
        let on_task = ActiveView {
            overview_open: false,
            board_or_tasks_open: false,
            project: Some("alpha".to_owned()),
            task: Some(TaskKey {
                repository: "Org/Repo".to_owned(),
                number: 42,
            }),
            ..ActiveView::default()
        };

        // Matches JSON tuple, github: prefix, plain owner/repo#num, and empty ID.
        for matching_id in [
            r#"["github","org/repo",99]"#,
            r#"["github","ORG/REPO",42]"#,
            "github:org/repo#99",
            "Org/repo#42",
            "",
        ] {
            let plan = plan_invalidation(&notice("item", matching_id), &on_task);
            assert!(
                plan.task,
                "expected `{matching_id}` to refresh matching task"
            );
            assert!(!plan.overview);
            assert!(!plan.desk);
            assert!(!plan.project);
        }

        // Ignores other repositories, schedule keys, and malformed IDs.
        for non_matching_id in [
            r#"["github","other/repo",42]"#,
            "github:other/repo#42",
            "other/repo#42",
            "org/repo",
            "invalid",
            r#"["github","org/repo",0]"#,
        ] {
            let plan = plan_invalidation(&notice("item", non_matching_id), &on_task);
            assert!(
                !plan.task,
                "expected `{non_matching_id}` NOT to refresh task"
            );
        }
    }

    #[test]
    fn configuration_notice_respects_board_and_loops_route_focus() {
        let cfg = notice("configuration", "instance");

        let active_flow = ActiveView {
            overview_open: false,
            board_or_tasks_open: false,
            project: Some("usine".to_owned()),
            loops_open: true,
            ..ActiveView::default()
        };
        let plan = plan_invalidation(&cfg, &active_flow);
        assert!(plan.overview_shell && plan.attention && !plan.overview);
        assert!(plan.configuration);
        assert!(plan.flow_project);
        assert!(plan.conversation_status);
        assert!(plan.capabilities);
        assert!(plan.agents);
        assert!(!plan.project);

        let on_board = ActiveView {
            overview_open: false,
            board_or_tasks_open: true,
            project: Some("usine".to_owned()),
            loops_open: false,
            ..ActiveView::default()
        };
        let board_plan = plan_invalidation(&cfg, &on_board);
        assert!(board_plan.overview_shell && board_plan.attention && !board_plan.overview);
        assert!(board_plan.project);
        assert!(board_plan.conversation_status);
        assert!(!board_plan.run_tail);
        assert!(!board_plan.configuration);
        assert!(!board_plan.flow_project);
        assert!(board_plan.capabilities);
        assert!(board_plan.agents);

        let with_open_run = ActiveView {
            overview_open: false,
            board_or_tasks_open: false,
            run_id: Some("run-1".to_owned()),
            ..ActiveView::default()
        };
        let run_plan = plan_invalidation(&cfg, &with_open_run);
        assert!(run_plan.overview_shell && run_plan.attention && !run_plan.overview);
        assert!(run_plan.run_tail);
        assert!(!run_plan.run_github_changes);
    }

    #[test]
    fn reset_notice_refreshes_all_active_reads() {
        let view = ActiveView {
            overview_open: false,
            board_or_tasks_open: true,
            project: Some("alpha".to_owned()),
            task: Some(TaskKey {
                repository: "org/repo".to_owned(),
                number: 7,
            }),
            run_id: Some("run-1".to_owned()),
            ..ActiveView::default()
        };
        let reset = ChangeNotice {
            revision: 99,
            reset: true,
            changes: Vec::new(),
        };
        let plan = plan_invalidation(&reset, &view);
        assert!(plan.overview);
        assert!(!plan.overview_shell);
        assert!(plan.attention);
        assert!(plan.desk);
        assert!(plan.project);
        assert!(plan.task);
        assert!(plan.run_tail);
        assert!(plan.run_github_changes);
        assert!(plan.capabilities);
        assert!(plan.agents);
        assert!(plan.conversation_status);
        assert!(plan.conversations);
    }

    #[test]
    fn conversation_and_permission_notices_always_refresh_conversations_across_routes() {
        let on_overview = ActiveView {
            overview_open: true,
            conversations_open: false,
            conversation_id: None,
            ..ActiveView::default()
        };

        let conv_plan = plan_invalidation(&notice("conversation", "conv-9"), &on_overview);
        assert!(
            conv_plan.conversations,
            "unread count must stay live on Overview"
        );
        assert!(!conv_plan.active_conversation);
        assert!(!conv_plan.conversation_status);
        assert!(!conv_plan.overview);

        let perm_plan = plan_invalidation(&notice("permission", "req-1"), &on_overview);
        assert!(
            perm_plan.conversations,
            "permission updates must refresh conversations list globally"
        );
        assert!(!perm_plan.active_conversation);

        let with_active = ActiveView {
            overview_open: false,
            conversations_open: true,
            conversation_id: Some("conv-9".to_owned()),
            ..ActiveView::default()
        };
        let matching = plan_invalidation(&notice("conversation", "conv-9"), &with_active);
        assert!(matching.conversations);
        assert!(matching.active_conversation);

        let wildcard = plan_invalidation(&notice("conversation", ""), &with_active);
        assert!(wildcard.conversations);
        assert!(wildcard.active_conversation);

        let other_conv = plan_invalidation(&notice("conversation", "conv-other"), &with_active);
        assert!(other_conv.conversations);
        assert!(!other_conv.active_conversation);

        let perm_active = plan_invalidation(&notice("permission", "req-2"), &with_active);
        assert!(perm_active.conversations);
        assert!(perm_active.active_conversation);
    }

    #[test]
    fn full_mode_views_invalidate_on_configuration_worker_permission_and_statistics_notices() {
        use crate::commands::ConfigSection;

        // Statistics on Overview refresh on `run` and `activity` only when statistics are active.
        let mut overview_with_stats = ActiveView {
            overview_open: true,
            statistics_active: true,
            run_statistics_active: true,
            ..ActiveView::default()
        };
        let run_stats_plan = plan_invalidation(&notice("run", "run-7"), &overview_with_stats);
        assert!(run_stats_plan.statistics);
        assert!(run_stats_plan.run_statistics);

        let act_stats_plan =
            plan_invalidation(&notice("activity", "instance"), &overview_with_stats);
        assert!(act_stats_plan.desk);
        assert!(act_stats_plan.statistics);
        assert!(act_stats_plan.run_statistics);

        // Navigating away from Overview suppresses statistics refreshes.
        overview_with_stats.enter_config_section(ConfigSection::Workers);
        assert!(!plan_invalidation(&notice("run", "run-7"), &overview_with_stats).statistics);

        // Workers section refreshes `workers` + `configuration` on both `worker` and `configuration`.
        let worker_plan = plan_invalidation(&notice("worker", "build-1"), &overview_with_stats);
        assert!(worker_plan.workers);
        assert!(worker_plan.configuration);
        assert!(!worker_plan.desk);

        let cfg_on_workers =
            plan_invalidation(&notice("configuration", "instance"), &overview_with_stats);
        assert!(cfg_on_workers.workers);
        assert!(cfg_on_workers.configuration);
        assert!(cfg_on_workers.session);
        assert!(!cfg_on_workers.upgrade);

        // Upgrades section refreshes `upgrade` on `configuration`.
        let mut on_upgrades = ActiveView::default();
        on_upgrades.enter_config_section(ConfigSection::Upgrades);
        let upg_plan = plan_invalidation(&notice("configuration", "instance"), &on_upgrades);
        assert!(upg_plan.upgrade);
        assert!(!upg_plan.workers);

        // History section refreshes `config_revisions` + `configuration` on `configuration`.
        let mut on_history = ActiveView::default();
        on_history.enter_config_section(ConfigSection::History {
            project: Some("core".to_owned()),
            kind: None,
            identifier: None,
        });
        let hist_plan = plan_invalidation(&notice("configuration", "instance"), &on_history);
        assert!(hist_plan.config_revisions);
        assert!(hist_plan.configuration);

        // Supervisor permissions section refreshes grants & allowed calls on `permission`.
        let mut on_perms = ActiveView::default();
        on_perms.enter_config_section(ConfigSection::SupervisorPermissions);
        let perm_plan = plan_invalidation(&notice("permission", "grant-1"), &on_perms);
        assert!(perm_plan.supervisor_grants);
        assert!(perm_plan.supervisor_actions);
        assert!(perm_plan.conversations);

        // M5: SupervisorPermissions is configuration-active and keeps Members & Configuration relevant.
        assert!(on_perms.is_configuration_active());
        assert!(on_perms.is_slot_relevant(&crate::runtime::refresh::RefreshSlot::Members));
        let cfg_on_perms = plan_invalidation(&notice("configuration", "instance"), &on_perms);
        assert!(cfg_on_perms.configuration);
        assert!(cfg_on_perms.session);

        // C2: InstanceSettings activates Configuration + Providers + Upgrades independently of Setup.
        let mut on_instance = ActiveView::default();
        on_instance.enter_config_section(ConfigSection::InstanceSettings);
        assert!(on_instance.is_configuration_active());
        assert!(on_instance.is_providers_active());
        assert!(on_instance.is_upgrades_active());
        assert!(!on_instance.setup_open);
        let cfg_on_instance = plan_invalidation(&notice("configuration", "instance"), &on_instance);
        assert!(cfg_on_instance.configuration);
        assert!(cfg_on_instance.providers);
        assert!(cfg_on_instance.upgrade);
        assert!(!cfg_on_instance.setup);

        // M2: AgentDetail (ConfigSection::Configuration) keeps Statistics relevant when active.
        let mut on_agent_detail = ActiveView::default();
        on_agent_detail.enter_config_section(ConfigSection::Configuration);
        on_agent_detail.statistics_active = true;
        assert!(
            on_agent_detail.is_slot_relevant(&crate::runtime::refresh::RefreshSlot::Statistics)
        );
        assert!(plan_invalidation(&notice("run", "run-9"), &on_agent_detail).statistics);
    }

    #[test]
    fn item_target_uses_explicit_repository_field() {
        let on_task = ActiveView {
            overview_open: false,
            board_or_tasks_open: false,
            project: Some("alpha".to_owned()),
            task: Some(TaskKey {
                repository: "Org/Repo".to_owned(),
                number: 42,
            }),
            ..ActiveView::default()
        };

        // Plugin-sourced item key does not contain `owner/repo#num`, so `target.repository` matches.
        let plugin_item = ChangeNotice {
            revision: 5,
            reset: false,
            changes: vec![ChangeTarget {
                kind: "item".to_owned(),
                id: "sentry:issue:9981".to_owned(),
                repository: Some("org/repo".to_owned()),
            }],
        };
        let plan = plan_invalidation(&plugin_item, &on_task);
        assert!(plan.task);
        assert!(!plan.overview);

        let other_repo_item = ChangeNotice {
            revision: 6,
            reset: false,
            changes: vec![ChangeTarget {
                kind: "item".to_owned(),
                id: "org/repo#42".to_owned(),
                repository: Some("other/repo".to_owned()),
            }],
        };
        assert!(!plan_invalidation(&other_repo_item, &on_task).task);
    }

    #[test]
    fn unknown_change_reloads_the_same_reads_as_reset_even_in_a_mixed_notice() {
        let mut unknown = notice("future_kind", "anything");
        unknown.changes.extend(notice("navigation", "").changes);
        let reset = ChangeNotice {
            reset: true,
            revision: 2,
            changes: vec![],
        };
        let mut view = ActiveView::default();
        let check = |view: &ActiveView| {
            let plan = plan_invalidation(&unknown, view);
            assert_eq!(plan, plan_invalidation(&reset, view));
            plan
        };
        view.enter_overview();
        assert!(check(&view).overview);
        view.enter_project("alpha".to_owned(), false);
        assert!(check(&view).project);
        view.enter_task(TaskKey {
            repository: "org/repo".to_owned(),
            number: 42,
        });
        assert!(check(&view).task);
        view.enter_config_section(ConfigSection::Members);
        let members = check(&view);
        assert!(members.members && members.github_identity);
        view.enter_config_section(ConfigSection::Tokens);
        let tokens = check(&view);
        assert!(tokens.tokens && tokens.plugin_operations);
    }
}
