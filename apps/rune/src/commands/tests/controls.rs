//! What the controls on screen run.

use std::cell::RefCell;
use std::rc::Rc;

use serde_json::from_value;
use usine_rune_core::api::types::{
    AuthInfoView, BoardLaneView, BoardTaskView, Can, HandedOffView, PermissionScope, ProjectView,
    PullRequestMergeCheckView, RunSummaryView, SupervisorRuleView,
};

use super::scripts::chord;
use super::*;
use crate::state::{
    BoardMenuSub, ConversationPanelView, CreateEntityStep, MergeCheck, Pending,
    TaskRunHistoryCache, TaskState,
};
use crate::ui::statistics::scatter_point_px;
use crate::ui::tests_layout::mount_scene;

/// Changes what a scene shows, before the scene opens.
type Prepare = fn(&mut AppState);

fn as_is(_: &mut AppState) {}

/// The key of a control, and the command it has to run.
type Control = (&'static str, &'static str);

const CONTROLS: &[(&str, Prepare, &[Control])] = &[
    (
        "sidebar",
        serves_the_web_app,
        &[
            ("sidebar-toggle", "sidebar.toggle"),
            ("toolbar-palette", "palette.open"),
            ("toolbar-conversations", "supervisor.toggle"),
            ("toolbar-notifications", "tray.toggle"),
            ("toolbar-open-browser", "browser.open"),
            ("toolbar-refresh", "view.refresh"),
            ("nav-start-conversation", "conversation.new-instance"),
            ("nav-new-project", "project.new"),
            (
                "nav-filter-conversations-archive-conv-2",
                "conversation.archive:conv-2",
            ),
            (
                "nav-filter-conversations-archive-conv-3",
                "conversation.archive:conv-3",
            ),
        ],
    ),
    (
        "sidebar-account-menu",
        as_is,
        &[
            ("sidebar-account-menu-item-tokens", "nav.tokens"),
            ("sidebar-account-menu-item-connections", "connections.open"),
            ("sidebar-account-menu-item-settings", "settings.open"),
            ("sidebar-account-menu-item-updates", "updates.open"),
            ("sidebar-account-menu-item-sign-out", "account.sign-out"),
        ],
    ),
    (
        "no-project-access",
        as_is,
        &[
            ("nav-tokens", "nav.tokens"),
            ("no-access-tokens", "nav.tokens"),
        ],
    ),
    (
        "notification-tray",
        as_is,
        &[("notification-tray-view-all", "nav.overview")],
    ),
    ("setup-banner", as_is, &[("finish-setup", "nav.setup")]),
    (
        "loops",
        as_is,
        &[
            ("flow-zoom-in", "flow.zoom-in"),
            ("flow-zoom-out", "flow.zoom-out"),
            ("flow-zoom-fit", "flow.fit"),
        ],
    ),
    // The board and the lists of tasks.
    (
        "board",
        hands_off_and_runs_without_a_card,
        &[
            ("board-card-acme/core#142", "task.open:core/acme/core#142"),
            ("card-ci-handoff-run-142", "run.open:run-142"),
            ("uncarded-run-row-run-audit", "run.open:run-audit"),
            ("uncarded-open-run-run-audit", "run.open:run-audit"),
        ],
    ),
    // Without another lane to move to, a card has a press of its own in place of the drag.
    (
        "board",
        |s| {
            let project = s.projects.get_mut("core").expect("project");
            project.board.lanes.retain(|lane| lane.id() == "working");
        },
        &[("board-card-acme/core#142", "task.open:core/acme/core#142")],
    ),
    (
        "board",
        opens_a_card_menu,
        &[
            ("card-menu-open-run", "run.open:run-142"),
            ("card-menu-history-run-run-older", "run.open:run-older"),
        ],
    ),
    (
        "tasks",
        hands_off_and_runs_without_a_card,
        &[
            ("task-row-acme/core#142", "task.open:core/acme/core#142"),
            ("task-ci-handoff-run-142", "run.open:run-142"),
        ],
    ),
    // One task.
    (
        "task",
        opened_by_a_run,
        &[
            ("task-opened-by-run-link", "run.open:run-origin"),
            ("task-opened-issue-run-0", "run.open:run-follow"),
            ("task-output-run-0", "run.open:run-142"),
            ("task-step-loop-run-142", "run.open:run-142"),
            ("task-step-open-run-run-142", "run.open:run-142"),
        ],
    ),
    (
        "task",
        |s| {
            let page = s.active_task.as_mut().expect("page");
            page.step_menu_run = Some("run-142".to_owned());
        },
        &[
            ("step-menu-open-run-142", "run.open:run-142"),
            ("step-menu-page-run-142", "run.open-page:core/run-142"),
        ],
    ),
    (
        "task-refresh-failed",
        as_is,
        &[("task-merge-btn-188", "task.merge:188")],
    ),
    (
        "task-multi-repo",
        as_is,
        &[("tasks-repo-pill-acme/sdk", "nav.tasks:core")],
    ),
    (
        "task-files-note-popover",
        as_is,
        &[("review-open-conversation", "supervisor.open:review-142")],
    ),
    (
        "task-not-found",
        as_is,
        &[("task-back-to-board", "nav.board:core")],
    ),
    // One run.
    (
        "run",
        as_is,
        &[
            ("breadcrumb-run-task", "task.open:core/acme/core#142"),
            ("run-page-task-link", "task.open:core/acme/core#142"),
        ],
    ),
    (
        "run-handed-off",
        |s| {
            let run = &mut s.active_run.as_mut().expect("run").detail;
            run.as_mut().expect("detail").run.handoff = Some(handoff("run-fix"));
        },
        &[("run-handoff-fix-run-fix", "run.open:run-fix")],
    ),
    (
        "run-trigger",
        |s| {
            let run = &mut s.active_run.as_mut().expect("run").detail;
            run.as_mut().expect("detail").run.run_again =
                from_value(json!({ "from": "run-source" })).ok();
        },
        &[("run-again-source-run-source", "run.open:run-source")],
    ),
    (
        "run-drawer",
        as_is,
        &[
            ("run-drawer-expand", "run.open-page"),
            ("run-drawer-task-link", "task.open:core/acme/core#142"),
        ],
    ),
    // Overview.
    (
        "overview",
        |s| {
            let Some(FactoryOverview::Ready { needs_you, .. }) = &mut s.overview else {
                panic!("overview")
            };
            needs_you.push(NeedView::from_raw(json!({
                "_tag": "PermissionRequestNeed", "id": "ask", "conversation": "conv-9",
            })));
        },
        &[("need-open-conversation-ask", "supervisor.open:conv-9")],
    ),
    // Conversations, and the references and links in their texts.
    (
        "conversations",
        |s| {
            let view = s.active_conversation.as_mut().expect("conversation");
            view.conversation.anchor = Some(json!({ "kind": "run", "reference": "run-9" }));
        },
        &[
            ("conv-anchor-run-9", "run.open:run-9"),
            ("ref-loop-0", "loop.open:core/review"),
            (
                "ref-task-page-reply-turn-1-b0-139-1",
                "task.open:core/acme/core#139",
            ),
            (
                "ref-run-page-reply-turn-1-b0-01234567-3",
                "run.open:0123456789abcdef0123456789abcdef",
            ),
        ],
    ),
    (
        "conversations",
        |s| says(s, "`coding-agent` writes."),
        &[("ref-agent-0", "agent.open:coding-agent")],
    ),
    (
        "conversations",
        |s| says(s, "`local-worker` is full."),
        &[("ref-worker-0", "worker.open:local-worker")],
    ),
    (
        "conversations",
        |s| {
            says(
                s,
                "See [the loops](/projects/core/loops) after `core/review`.",
            )
        },
        &[("md-link-0", "nav.loops:core")],
    ),
    (
        "conversations-computer-offer",
        as_is,
        &[
            ("computer-offer-use", "computer.toggle"),
            ("computer-offer-decline", "computer.decline"),
        ],
    ),
    (
        "conversations-usage-limit",
        as_is,
        &[
            ("turn-try-again-turn-2", "turn.try-again:turn-2"),
            ("turn-run-on-instance-turn-2", "turn.run-on-instance:turn-2"),
        ],
    ),
    (
        "conversations-turn-waiting",
        as_is,
        &[("turn-cancel-turn-2", "turn.cancel:turn-2")],
    ),
    // The settings of this computer.
    (
        "computer-not-installed",
        as_is,
        &[
            ("settings-computer.check", "computer.check"),
            ("settings-computer.install_codex", "computer.install:codex"),
            ("computer-copy-codex", "computer.copy-command:codex"),
        ],
    ),
    (
        "computer-not-signed-in",
        as_is,
        &[
            (
                "settings-computer.cancel-sign-in",
                "computer.cancel-sign-in",
            ),
            (
                "settings-computer.terminal-sign-in_claude",
                "computer.terminal-sign-in:claude",
            ),
            ("settings-computer.remove_studio", "computer.remove:studio"),
        ],
    ),
    (
        "computer-not-signed-in",
        |s| s.computers.removing = Some("studio".to_owned()),
        &[("computer-keep-studio", "computer.keep")],
    ),
    (
        "conversations-quit",
        as_is,
        &[("quit-cancel-btn", "app.keep-running")],
    ),
    (
        "inbox-hover",
        as_is,
        &[
            ("conv-panel-popout", "supervisor.open-page"),
            (
                "panel-conv-filter-archive-conv-2",
                "conversation.archive:conv-2",
            ),
            (
                "panel-conv-filter-archive-conv-3",
                "conversation.archive:conv-3",
            ),
        ],
    ),
    // The drawer of a loop.
    (
        "loops-menu",
        |s| s.loops_ui.drawer_overlay = None,
        &[("drawer-edit-agent-btn", "agent.open:coding-agent")],
    ),
    (
        "loops-menu",
        as_is,
        &[(
            "drawer-actions-menu-item-history",
            "history.open:loop/core/implement@core",
        )],
    ),
    // The settings of a project.
    (
        "project-settings",
        |s| {
            let configuration = s.configuration.as_mut().expect("configuration");
            let repositories = &mut configuration.repositories;
            repositories.retain(|repository| repository.name == "acme/core");
        },
        &[
            ("project-tab-general-core", "nav.project-settings:core"),
            ("project-tab-access-core", "nav.project-access:core"),
            ("project-tab-history-core", "nav.project-history:core"),
            (
                "project-repo-configure-core-acme_core",
                "repository.open:core/acme/core",
            ),
            ("project-register-repos-link-core", "nav.settings"),
            (
                "entity-view-history-project-core",
                "history.open:project/core@core",
            ),
        ],
    ),
    (
        "project-settings",
        |s| {
            open_page(
                s,
                Route::ProjectRepository {
                    project: "core".to_owned(),
                    repository: "acme/core".to_owned(),
                },
            );
        },
        &[
            ("repo-fact-project-acme_core", "nav.project-settings:core"),
            ("repo-fact-board-acme_core", "nav.board:core"),
            ("repo-fact-loop-acme_core-0", "loop.open:core/implement"),
        ],
    ),
    (
        "project-settings",
        |s| open_page(s, Route::NewProject),
        &[("create-entity-cancel-project", "nav.overview")],
    ),
    (
        "project-access",
        as_is,
        &[(
            "access-binding-row-grace-core-maintainer",
            "binding.open:core/grace-core-maintainer",
        )],
    ),
    (
        "editor-file-error",
        as_is,
        &[(
            "entity-view-history-loop-core_review",
            "history.open:loop/core/review@core",
        )],
    ),
    // The settings of the instance.
    (
        "instance-settings",
        |s| {
            let configuration = s.configuration.as_mut().expect("configuration");
            configuration.rules = vec![SupervisorRuleView {
                name: "triage".to_owned(),
                scope: PermissionScope::Instance,
                stream: "github.issue".to_owned(),
                paused: false,
                active: true,
            }];
        },
        &[
            ("instance-tab-general", "nav.settings"),
            ("instance-tab-access", "nav.access"),
            ("instance-tab-history", "nav.history"),
            ("instance-open-plugins-link", "nav.plugins"),
            (
                "instance-unassigned-repo-acme_sandbox-tools",
                "repository.open:acme/sandbox-tools",
            ),
            ("new-supervisor-rule", "rule.new"),
            ("rule-edit-triage", "rule.open:triage"),
            ("rule-history-triage", "history.open:rule/triage"),
            (
                "entity-view-history-settings-instance",
                "history.open:settings/instance",
            ),
        ],
    ),
    (
        "instance-settings",
        |s| {
            open_page(
                s,
                Route::InstanceRule {
                    rule: "triage".to_owned(),
                },
            );
        },
        &[("rule-back", "nav.settings")],
    ),
    (
        "access",
        as_is,
        &[
            (
                "access-binding-row-operator-admin",
                "binding.open:operator-admin",
            ),
            ("access-call-open-req-901", "conversation.open:conv-1"),
        ],
    ),
    (
        "access",
        |s| {
            s.members_ui.members.clear();
            s.members_ui.loading = false;
            s.entity_editor.start_create("binding", None, None);
            s.entity_editor.create_step = CreateEntityStep::Form;
        },
        &[("binding-open-members", "nav.members")],
    ),
    (
        "members",
        as_is,
        &[
            (
                "member-binding-chip-operator-admin",
                "binding.open:operator-admin",
            ),
            (
                "member-binding-chip-grace-core-maintainer",
                "binding.open:core/grace-core-maintainer",
            ),
            ("member-add-binding-1002", "binding.new:grace"),
        ],
    ),
    (
        "agents",
        as_is,
        &[
            ("agent-row-coding-agent", "agent.open:coding-agent"),
            (
                "invalid-agent-row-legacy-agent-0",
                "agent.open:legacy-agent",
            ),
        ],
    ),
    (
        "agent-detail",
        as_is,
        &[
            ("agent-ref-loop-coding-agent-0", "loop.open:core/implement"),
            (
                "entity-view-history-agent-coding-agent",
                "history.open:agent/coding-agent",
            ),
        ],
    ),
    (
        "workers",
        as_is,
        &[("worker-row-open-local-worker", "worker.open:local-worker")],
    ),
    (
        "worker-detail",
        as_is,
        &[
            ("worker-attempt-run-142", "run.open:run-142"),
            ("worker-machine-run-eu-hetzner-1-0", "run.open:run-142"),
        ],
    ),
    (
        "workers",
        |s| {
            open_page(
                s,
                Route::WorkerDetail {
                    worker: "gone".to_owned(),
                },
            );
        },
        &[("worker-missing-back", "nav.workers")],
    ),
    (
        "plugins",
        as_is,
        &[("plugin-configure-source-sync", "plugin.open:source-sync")],
    ),
    (
        "plugins",
        |s| {
            open_page(
                s,
                Route::PluginDetail {
                    name: "gone".to_owned(),
                },
            );
            s.entity_editor.loading = false;
            s.entity_editor.load_error = Some("404".to_owned());
        },
        &[("plugin-missing-history-gone", "nav.history")],
    ),
];

/// Controls with a tooltip that run a command of the page, which [`replace`] can't stand in for, or
/// that need more than a scene has.
const MORE_TOOLTIPS: &[(&str, Prepare, &[Control])] = &[
    (
        "run",
        |s| {
            let run = &mut s.active_run.as_mut().expect("run").detail;
            let run = &mut run.as_mut().expect("detail").run;
            run.can.apply_ci_labels = Can::allowed();
            run.can.pick_outcome = Can::allowed();
            run.pickable_outcomes = Some(vec!["fixed".to_owned(), "stuck".to_owned()]);
        },
        &[
            ("run-page-action-ci-labels", "run.apply-ci-labels"),
            ("run-page-action-pick-0", "run.pick-outcome:fixed"),
            ("run-page-action-pick-1", "run.pick-outcome:stuck"),
            ("session-composer-interrupt", "session.pause"),
        ],
    ),
    (
        "overview",
        |s| {
            let Some(FactoryOverview::Ready { needs_you, .. }) = &mut s.overview else {
                panic!("overview")
            };
            let attempt = |id: u8| {
                json!({
                    "attemptId": format!("attempt-{id}"), "runId": format!("run-{id}"),
                    "loop": "core/review", "repository": "acme/core", "attemptNumber": 1,
                })
            };
            needs_you.push(NeedView::from_raw(json!({
                "_tag": "UnresponsiveWorkerNeed", "id": "lost", "worker": "local-worker",
                "attempts": [attempt(1), attempt(2)],
            })));
        },
        &[
            ("need-attempt-lost-attempt-1", "run.open:run-1"),
            ("need-attempt-lost-attempt-2", "run.open:run-2"),
        ],
    ),
    // The panel keeps the turns that it drew before, where a page draws them again.
    (
        "conversations",
        opens_the_panel,
        &[
            ("ref-loop-0", "loop.open:core/review"),
            (
                "ref-run-panel-reply-turn-1-b0-01234567-3",
                "run.open:0123456789abcdef0123456789abcdef",
            ),
        ],
    ),
];

/// Shows the conversation in the panel over another page.
pub(super) fn opens_the_panel(state: &mut AppState) {
    let view = state.active_conversation.as_ref().expect("conversation");
    let id = view.conversation.id.clone();
    state.route = Route::Overview;
    state.conversation_panel.open = true;
    state.conversation_panel.view = ConversationPanelView::Thread(id);
}

fn serves_the_web_app(state: &mut AppState) {
    state.server.url = Some("http://127.0.0.1:4000".to_owned());
}

fn handoff(fix_run: &str) -> HandedOffView {
    from_value(json!({
        "reason": "Unit check failed", "head": "abcdef1234567890",
        "fixLoop": "core/fix-ci", "fixRunId": fix_run,
    }))
    .expect("handoff")
}

/// The project as the board has it, and as the list of tasks has it.
fn projects(state: &mut AppState) -> impl Iterator<Item = &mut ProjectView> {
    let summary = state.projects.get_mut("core").into_iter();
    summary.chain(state.projects_full.get_mut("core"))
}

fn task(project: &mut ProjectView) -> &mut BoardTaskView {
    let lanes = project.board.lanes.iter_mut().flat_map(|lane| match lane {
        BoardLaneView::WritableBoardLane { items, .. }
        | BoardLaneView::ReadOnlyBoardLane { items, .. } => items,
    });
    let mut tasks = lanes.filter(|task| task.number == 142);
    tasks.next().expect("task")
}

fn hands_off_and_runs_without_a_card(state: &mut AppState) {
    for project in projects(state) {
        let task = task(project);
        let run: RunSummaryView = task.run.clone().expect("run");
        task.run_context = vec![RunSummaryView {
            id: "run-source".to_owned(),
            handoff: Some(handoff(&run.id)),
            ..run.clone()
        }];
        project.runs = Some(vec![RunSummaryView {
            id: "run-audit".to_owned(),
            item_key: "schedule:core/audit".to_owned(),
            ..run
        }]);
    }
}

/// Opens **Run history** in the menu of a card, with two past runs.
pub(super) fn opens_a_card_menu(state: &mut AppState) {
    let task = task(projects(state).next().expect("project"));
    let run = task.run.clone().expect("run");
    let runs = ["run-older", "run-oldest"].map(|id| RunSummaryView {
        id: id.to_owned(),
        ..run.clone()
    });
    let of = (task.repository.clone(), task.number);
    let menu = &mut state.board_ui;
    menu.open_menu_item = Some("acme/core#142".to_owned());
    menu.open_menu_sub = Some(BoardMenuSub::RunHistory);
    let history = TaskRunHistoryCache {
        runs: Some(runs.to_vec()),
        ..Default::default()
    };
    menu.run_history.insert(of, history);
}

fn opened_by_a_run(state: &mut AppState) {
    let page = state.active_task.as_mut().expect("page");
    let task = page.task.as_mut().expect("task");
    task.opened_by = from_value(json!({
        "runId": "run-origin",
        "item": { "key": "linear:1", "source": "linear", "stream": "issues", "label": "ENG-1" },
    }))
    .expect("link");
    task.issues = from_value(json!([{
        "runId": "run-follow",
        "issue": {
            "_tag": "VerifiedIssue", "number": 215, "title": "Add jitter",
            "url": "https://github.com/acme/core/issues/215", "at": "2026-12-08T21:25:00Z",
        },
    }]))
    .expect("links");
}

/// Replaces the supervisor's first answer. The agents and the workers have names in it, as on the
/// pages of the settings.
pub(super) fn says(state: &mut AppState, text: &str) {
    let mut settings = AppState::new("/tmp/usine-test".into(), None);
    let (_, show) = scenes()
        .iter()
        .find(|(name, _)| *name == "agents")
        .expect("scene");
    show(&mut settings);
    let settings = settings.configuration.expect("configuration");
    let configuration = state.configuration.as_mut().expect("configuration");
    configuration.agents = settings.agents;
    configuration.workers = settings.workers;
    let Some(FactoryOverview::Ready { web_pages, .. }) = &mut state.overview else {
        panic!("overview")
    };
    *web_pages = "all".to_owned();
    let view = state.active_conversation.as_mut().expect("conversation");
    let mut answers = view.messages.iter_mut();
    let answer = answers.find(|message| message.role == "supervisor");
    answer.expect("answer").body = json!(text);
}

type Ran = Rc<RefCell<Vec<CommandCall>>>;

/// Puts a command that only notes its target in place of the one that `call` names.
fn replace(rt: &mut Runtime<AppState>, call: &CommandCall) -> Ran {
    let ran = Ran::default();
    let (id, notes) = (call.id.clone(), ran.clone());
    let command = Command::on_target(call.id.clone(), move |_, target, _| {
        let target = (!target.is_empty()).then(|| target.to_owned());
        let id = id.clone();
        notes.borrow_mut().push(CommandCall { id, target });
    })
    .default_target(|_| Some(String::new()));
    let script = Owner::Script("acme".to_owned());
    rt.state.commands.register_for(script, command);
    rt.invalidate();
    frame(rt);
    ran
}

/// Catches a control that acts by itself, so that its key and a command that takes its place do
/// something else, and one that names another item than its own.
#[test]
fn every_control_runs_the_command_that_a_key_would_run() {
    let mut problems = Vec::new();
    for (scene, prepare, controls) in CONTROLS {
        for (control, call) in *controls {
            // Tall enough for a control at the end of a page.
            let (mut rt, _sent) = mount_scene(scene, (1360.0, 3600.0), prepare);
            let ran = replace(&mut rt, &CommandCall::from(*call));
            let route = rt.state.route.clone();
            if let Err(error) = rt.try_click(control) {
                problems.push(format!("{scene}: {error}"));
                continue;
            }
            let ran: Vec<String> = ran.take().iter().map(ToString::to_string).collect();
            if ran != [*call] || rt.state.route != route {
                let opened = &rt.state.route;
                problems.push(format!("{scene}: {control} ran {ran:?}, opened {opened:?}"));
            }
        }
    }
    assert!(problems.is_empty(), "{problems:#?}");
}

/// Catches a control whose tooltip shows no key though its command has one, on screen or to a screen
/// reader, that shows the key of the control beside it, or that keeps a key from before a change of
/// the keymap.
#[test]
fn every_tooltip_of_a_control_shows_the_key_of_its_command() {
    let mut problems = Vec::new();
    let mut checked = HashSet::new();
    for (scene, prepare, controls) in CONTROLS.iter().chain(MORE_TOOLTIPS) {
        let (mut rt, _sent) = mount_scene(scene, (1360.0, 3600.0), prepare);
        for (_, bound) in *controls {
            let keymap = json!({ "mod+j": bound });
            let config = OperatorConfig {
                keymap,
                ..Default::default()
            };
            load(&mut rt, Ok(config));
            for element in rt.elements() {
                let (Some(key), Some(help)) = (element.key, element.help) else {
                    continue;
                };
                let Some((_, call)) = controls.iter().find(|(control, _)| *control == key) else {
                    continue;
                };
                checked.insert(*call);
                let shown = help.trim_end_matches(')').ends_with('J');
                // A link in a text has no place for a shortcut but its tooltip.
                let read = element.role == "link"
                    || (shortcut_of(&rt, &key) == chord("mod+j").label()) == shown;
                if shown != (call == bound) || !read {
                    problems.push(format!("{scene}: {key} has {help:?} with ⌘J on {bound}"));
                }
            }
        }
    }
    for (_, call) in MORE_TOOLTIPS.iter().flat_map(|(_, _, controls)| *controls) {
        assert!(checked.contains(call), "no tooltip for {call}");
    }
    assert!(problems.is_empty(), "{problems:#?}");
}

/// Catches a link in a text that hides the key of its page, that shows it for another address, or
/// that keeps its tooltip from before the address of the web app was known.
#[test]
fn a_link_in_a_text_shows_its_address_and_the_key_of_its_page() {
    let (mut rt, _sent) = mount_scene("conversations", (1360.0, 3600.0), |state| {
        let text = "See [loops](/projects/core/loops), [board](https://usine.acme.dev/projects/core), \
                    and [docs](https://docs.acme.dev/projects/core) after `core/review`.";
        says(state, text);
        opens_the_panel(state);
    });
    let config = OperatorConfig {
        keymap: json!({ "mod+j": "nav.board:core" }),
        ..Default::default()
    };
    load(&mut rt, Ok(config));
    let links = |rt: &Runtime<AppState>| -> Vec<String> {
        let mut links = rt.elements();
        links.retain(|e| e.key.as_deref().is_some_and(|k| k.starts_with("md-link")));
        links.into_iter().filter_map(|link| link.help).collect()
    };
    let loops = "/projects/core/loops";
    let board = "https://usine.acme.dev/projects/core";
    let docs = "https://docs.acme.dev/projects/core";
    assert_eq!(links(&rt), [loops, board, docs]);

    let info = AuthInfoView {
        github: true,
        ui_url: Some("https://usine.acme.dev".to_owned()),
    };
    rt.update(|state, tx| state.apply_backend_event(BackendEvent::AuthInfoLoaded(info), tx));
    frame(&mut rt);
    let board = format!("{board} ({})", chord("mod+j").label());
    assert_eq!(links(&rt), [loops, board.as_str(), docs]);
}

/// The server's answer about merging `pull`.
fn checked(page: &mut TaskState, pull: u64) -> &mut PullRequestMergeCheckView {
    match page.merge_checks.get_mut(&pull) {
        Some(MergeCheck::Checked(check)) => check,
        other => panic!("no answer for #{pull}: {other:?}"),
    }
}

/// Adds #189 to the task page that offers to merge #188.
pub(super) fn offers_two_merges(state: &mut AppState) {
    let page = state.active_task.as_mut().expect("page");
    let task = page.task.as_mut().expect("task");
    let mut items = task.items.iter();
    let mut second = items.find(|item| item.number == 188).expect("pull").clone();
    second.number = 189;
    second.item_key = "acme/core#189".to_owned();
    task.items.push(second);
    let mut check = checked(page, 188).clone();
    check.pull_request = 189;
    page.merge_checks.insert(189, MergeCheck::Checked(check));
}

/// Catches a **Merge** button that hides the key of `task.merge` though the key acts on its pull
/// request, and one that shows the key though it acts on another pull request, or on none.
#[test]
fn the_key_of_merge_shows_on_the_pull_request_that_it_merges() {
    let (mut rt, _sent) = mount_scene("task-refresh-failed", (1360.0, 860.0), offers_two_merges);
    let config = OperatorConfig {
        keymap: json!({ "mod+j": "task.merge" }),
        ..Default::default()
    };
    load(&mut rt, Ok(config));
    let shows = |rt: &Runtime<AppState>, pull: u64| {
        let key = format!("task-merge-btn-{pull}");
        let label = shortcut_of(rt, &key);
        assert!(
            label.is_null() || label == chord("mod+j").label(),
            "{label}"
        );
        !label.is_null()
    };
    let merges = |rt: &mut Runtime<AppState>| {
        press(rt, shortcut('j'));
        let page = rt.state.active_task.as_mut().expect("page");
        let confirms = page.confirm_merge_pr.take();
        rt.invalidate();
        frame(rt);
        confirms.map(|confirmation| confirmation.pull_number)
    };
    assert_eq!([188, 189].map(|pull| shows(&rt, pull)), [true, false]);
    assert_eq!(merges(&mut rt), Some(188));

    let page = rt.state.active_task.as_mut().expect("page");
    checked(page, 188).can.merge.allowed = false;
    rt.invalidate();
    frame(&mut rt);
    assert_eq!([188, 189].map(|pull| shows(&rt, pull)), [false, true]);
    assert_eq!(merges(&mut rt), Some(189));

    // The key acts on neither while one merges, and only the other one has a button.
    for (merging, other) in [(188, 189), (189, 188)] {
        let page = rt.state.active_task.as_mut().expect("page");
        checked(page, 188).can.merge.allowed = true;
        page.ask(Pending::Merge(merging));
        rt.invalidate();
        frame(&mut rt);
        assert!(!shows(&rt, other), "#{merging} merges");
        assert_eq!(merges(&mut rt), None, "#{merging} merges");
        let page = rt.state.active_task.as_mut().expect("page");
        assert!(page.answered(&Pending::Merge(merging)));
    }
}

/// Catches a point of the chart that opens its task by itself.
#[test]
fn a_point_of_the_chart_runs_the_command_of_its_task() {
    let (mut rt, _sent) = mount_scene("overview-stats", (1360.0, 3600.0), as_is);
    let statistics = &rt.state.statistics;
    let view = statistics.data_by_window[&statistics.window].clone();
    let plot = rt.state.scatter_plot_data(&view);
    let point = plot.points.last().expect("point");
    let task = crate::commands::task_target("core", &point.repository, point.number);
    let ran = replace(&mut rt, &task);
    let mut elements = rt.elements().into_iter();
    let chart = elements.find(|e| e.key.as_deref() == Some("stats-scatter-plot-wrap"));
    let [x, y, w, h] = chart.expect("chart").rect;
    let [dx, dy] = scatter_point_px(point.x_frac, point.y_frac, w, h);
    rt.pointer_move(x + dx, y + dy);
    rt.pointer_down(x + dx, y + dy);
    rt.pointer_up(x + dx, y + dy);
    frame(&mut rt);
    assert_eq!(ran.take(), [task]);
}
