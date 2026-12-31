use std::collections::HashMap;

use crate::api::types::{
    AgentBrain, AgentConfigSummary, BoardItemLink, BoardLaneView, BoardTaskView, BoardView,
    ConfigProjectView, ConfigurationView, DeskView, FactoryOverview, LabelView, LoopFileView,
    LoopView, ProjectView, PullRequestRef, RunCan, RunStateView, RunSummaryView, StallReasonView,
    StalledItemView, TurnSourceView, UsageSummary, WorkerConfigurationView, WorkerDeskView,
    WorkerSlots,
};
use crate::references::{
    RawReference, ReferenceCatalog, ReferenceScope, ResolvedExternalIssueRef, ResolvedLabelRef,
    ResolvedLoopRef, ResolvedReference, ResolvedRunRef, ResolvedSourceRef, has_reference_candidate,
    parse_code_reference, resolve_reference, scan_text_references,
};

const RUN_HEX: &str = "0f3c9a1b2d4e5f60718293a4b5c6d7e8";
const REVISION: &str = "0123456789abcdef0123456789abcdef01234567";

#[test]
fn scans_prose_references_and_enforces_boundaries_on_ascii_and_unicode() {
    let prose = format!("Merged (#1304), then basaltbytes/usine#12 and run {RUN_HEX}.");
    let found = scan_text_references(&prose);
    assert_eq!(found.len(), 3);
    assert_eq!(&prose[found[0].start..found[0].end], "#1304");
    assert_eq!(
        found[0].reference,
        RawReference::Task {
            repository: None,
            number: 1304,
        }
    );
    assert_eq!(&prose[found[1].start..found[1].end], "basaltbytes/usine#12");
    assert_eq!(
        found[1].reference,
        RawReference::Task {
            repository: Some("basaltbytes/usine".to_owned()),
            number: 12,
        }
    );
    assert_eq!(&prose[found[2].start..found[2].end], RUN_HEX);
    assert_eq!(
        found[2].reference,
        RawReference::Run {
            id: RUN_HEX.to_owned(),
        }
    );

    // French/Unicode + emoji prose must slice safely on UTF-8 boundaries.
    let french = format!(
        "Révision terminée 🎉 — voir «#42», basaltbytes/usine#7 et le run «{RUN_HEX}» (déjà fusionné)."
    );
    let fr_matches = scan_text_references(&french);
    assert_eq!(fr_matches.len(), 3);
    assert_eq!(&french[fr_matches[0].start..fr_matches[0].end], "#42");
    assert_eq!(
        &french[fr_matches[1].start..fr_matches[1].end],
        "basaltbytes/usine#7"
    );
    assert_eq!(&french[fr_matches[2].start..fr_matches[2].end], RUN_HEX);

    // Non-references that must stay plain text.
    for text in [
        "C#1 and PR#12",
        "issue-#3",
        "a/b/c#4",
        "#0 and #12a",
        "#1234567890",
        "&#123;",
        "https://example.com/foo#12",
        &format!("{RUN_HEX}0 is a longer ID"),
        &format!("x{RUN_HEX}"),
        &format!("{RUN_HEX}-extra"),
        "commit 0f3c9a1b2d4e5f60718293a4b5c6d7e8f9a0b1c2",
    ] {
        assert!(
            scan_text_references(text).is_empty(),
            "expected no matches in `{text}`"
        );
    }
}

#[test]
fn parses_code_spans_as_task_run_source_name_or_none() {
    assert_eq!(
        parse_code_reference("#40"),
        Some(RawReference::Task {
            repository: None,
            number: 40,
        })
    );
    assert_eq!(
        parse_code_reference("basaltbytes/usine#12"),
        Some(RawReference::Task {
            repository: Some("basaltbytes/usine".to_owned()),
            number: 12,
        })
    );
    assert_eq!(
        parse_code_reference(RUN_HEX),
        Some(RawReference::Run {
            id: RUN_HEX.to_owned(),
        })
    );
    assert_eq!(
        parse_code_reference(" basaltbytes/usine/packages/executor/src/supervisor/storage.ts:36 "),
        Some(RawReference::Source {
            path: "basaltbytes/usine/packages/executor/src/supervisor/storage.ts".to_owned(),
            start_line: 36,
            end_line: None,
        })
    );
    assert_eq!(
        parse_code_reference("acme/app/src/a.ts:8-12"),
        Some(RawReference::Source {
            path: "acme/app/src/a.ts".to_owned(),
            start_line: 8,
            end_line: Some(12),
        })
    );
    // Reversed line range drops `end_line` verbatim to apps/web.
    assert_eq!(
        parse_code_reference("acme/app/src/a.ts:8-3"),
        Some(RawReference::Source {
            path: "acme/app/src/a.ts".to_owned(),
            start_line: 8,
            end_line: None,
        })
    );
    assert_eq!(
        parse_code_reference("ready-for-agent"),
        Some(RawReference::Name {
            value: "ready-for-agent".to_owned(),
        })
    );
    assert_eq!(
        parse_code_reference("usine/implement"),
        Some(RawReference::Name {
            value: "usine/implement".to_owned(),
        })
    );
    for name_code in [
        "0f3c9a1b2d4e5f60718293a4b5c6d7e8f9a0b1c2",
        &format!("sha256:{RUN_HEX}{RUN_HEX}"),
        &format!("{RUN_HEX}/review/1"),
        &RUN_HEX.to_uppercase(),
        "révision-pr",
    ] {
        assert_eq!(
            parse_code_reference(name_code),
            Some(RawReference::Name {
                value: name_code.to_owned(),
            }),
            "expected Name for `{name_code}`"
        );
    }

    let too_long = "x".repeat(101);
    for rejected in ["", "   ", "const x = () => 1;", &too_long, "-flag", "a b`c"] {
        assert_eq!(
            parse_code_reference(rejected),
            None,
            "expected None for `{rejected}`"
        );
    }
}

#[test]
fn fast_path_candidate_detector_avoids_false_negatives_and_skips_plain_prose() {
    assert!(!has_reference_candidate(
        "Plain markdown heading\n\n# Heading without digits\nJust text."
    ));
    assert!(!has_reference_candidate("Color #000000 and hex deadbeef"));
    assert!(has_reference_candidate("Fixed #42 yesterday"));
    assert!(has_reference_candidate("See `review-pr` for details"));
    assert!(has_reference_candidate(&format!("Run {RUN_HEX} succeeded")));
}

fn sample_run(id: &str, loop_name: &str, state: &str) -> RunSummaryView {
    RunSummaryView {
        id: id.to_owned(),
        item_key: "basaltbytes/usine#40".to_owned(),
        loop_name: loop_name.to_owned(),
        repository: "basaltbytes/usine".to_owned(),
        agent: "developer".to_owned(),
        agent_brain: AgentBrain::default(),
        state: RunStateView::from(state),
        ci_wait: None,
        handoff: None,
        upgrade_wait: None,
        reconnection: None,
        provider_retry: None,
        machine_wait: None,
        reconnecting: None,
        loop_paused: false,
        opened_at: "2026-12-10T09:00:00Z".to_owned(),
        closed_at: None,
        attempts: Vec::new(),
        approval: None,
        approval_decision: None,
        run_again: None,
        pull_request_url: None,
        failure_unresolved: false,
        pickable_outcomes: None,
        incomplete_workflow_run_ids: None,
        can: RunCan::default(),
    }
}

fn item_link(repo: &str, kind: &str, number: u64, state: &str, title: &str) -> BoardItemLink {
    BoardItemLink {
        item_key: format!("{repo}#{number}"),
        kind: kind.to_owned(),
        number,
        title: title.to_owned(),
        url: format!("https://github.com/{repo}/issues/{number}"),
        state: state.to_owned(),
        labels: Vec::new(),
        conflicting: false,
    }
}

fn sample_project() -> ProjectView {
    let running_run = sample_run("run-again", "fix-ci", "Running");
    let waiting_run = sample_run("run-approve", "review-pr", "Waiting");
    let hex_run = sample_run(RUN_HEX, "implement", "Succeeded");

    let active_task = BoardTaskView {
        item_key: "basaltbytes/usine#42".to_owned(),
        kind: "pr".to_owned(),
        number: 42,
        title: "Fix gate".to_owned(),
        url: "https://github.com/basaltbytes/usine/pull/42".to_owned(),
        state: "pr-open".to_owned(),
        repository: "basaltbytes/usine".to_owned(),
        labels: vec!["ready-for-review".to_owned()],
        items: vec![
            item_link(
                "basaltbytes/usine",
                "issue",
                40,
                "issue-open",
                "Gate stalls",
            ),
            item_link("basaltbytes/usine", "pr", 41, "pr-closed", "Old attempt"),
            item_link("basaltbytes/usine", "pr", 42, "pr-open", "Fix gate"),
        ],
        pull_request: Some(PullRequestRef {
            number: 42,
            url: "https://github.com/basaltbytes/usine/pull/42".to_owned(),
            state: "pr-open".to_owned(),
        }),
        run_count: 2,
        attempt_count: 2,
        run_context: vec![waiting_run],
        loop_states: Vec::new(),
        run: Some(running_run),
        openings: Vec::new(),
        needs_you: false,
        conflicting: false,
        loops: vec!["fix-ci".to_owned()],
        usage: UsageSummary::default(),
        can: None,
    };

    let done_task = BoardTaskView {
        item_key: "basaltbytes/usine#1337".to_owned(),
        kind: "pr".to_owned(),
        number: 1337,
        title: "React Compiler".to_owned(),
        url: "https://github.com/basaltbytes/usine/pull/1337".to_owned(),
        state: "pr-merged".to_owned(),
        repository: "basaltbytes/usine".to_owned(),
        labels: Vec::new(),
        items: vec![
            item_link(
                "basaltbytes/usine",
                "issue",
                1321,
                "issue-closed",
                "Enable compiler",
            ),
            item_link(
                "basaltbytes/usine",
                "pr",
                1337,
                "pr-merged",
                "React Compiler",
            ),
        ],
        pull_request: Some(PullRequestRef {
            number: 1337,
            url: "https://github.com/basaltbytes/usine/pull/1337".to_owned(),
            state: "pr-merged".to_owned(),
        }),
        run_count: 1,
        attempt_count: 1,
        run_context: Vec::new(),
        loop_states: Vec::new(),
        run: Some(hex_run),
        openings: Vec::new(),
        needs_you: false,
        conflicting: false,
        loops: Vec::new(),
        usage: UsageSummary::default(),
        can: None,
    };

    ProjectView {
        id: Some("basaltbytes-usine".to_owned()),
        name: Some("Usine".to_owned()),
        repositories: vec!["basaltbytes/usine".to_owned()],
        repository: "basaltbytes/usine".to_owned(),
        status: "running".to_owned(),
        uncarded_runs: None,
        runs: Some(vec![sample_run(
            "deadbeef1234567890abcdef12345678",
            "triage",
            "Failed",
        )]),
        board: BoardView {
            lanes: vec![BoardLaneView::WritableBoardLane {
                id: "doing".to_owned(),
                name: "Doing".to_owned(),
                sources: Vec::new(),
                origin: "authored".to_owned(),
                labels: Vec::new(),
                items: vec![active_task, done_task],
                total_items: None,
            }],
            failures: Vec::new(),
        },
        labels: Some(vec![LabelView {
            name: "ready-for-review".to_owned(),
            color: Some("d93f0b".to_owned()),
            description: None,
        }]),
        preflight_findings: Vec::new(),
        can: None,
    }
}

fn sample_configuration() -> ConfigurationView {
    ConfigurationView {
        projects: vec![ConfigProjectView {
            id: "basaltbytes-usine".to_owned(),
            name: "Usine".to_owned(),
            repositories: vec!["basaltbytes/usine".to_owned()],
            ..ConfigProjectView::default()
        }],
        loops: vec![
            LoopFileView {
                name: "review-pr".to_owned(),
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "basaltbytes-usine/implement".to_owned(),
                ..LoopFileView::default()
            },
        ],
        agents: vec![AgentConfigSummary {
            name: "developer".to_owned(),
            ..AgentConfigSummary::default()
        }],
        workers: vec![WorkerConfigurationView {
            name: "eu-1".to_owned(),
            kind: "ssh".to_owned(),
            ..WorkerConfigurationView::default()
        }],
        ..ConfigurationView::default()
    }
}

#[test]
fn resolves_tasks_done_linked_pr_external_fallback_runs_labels_loops_and_excludes_agents_workers() {
    let project = sample_project();
    let cfg = sample_configuration();
    let desk = DeskView {
        workers: vec![WorkerDeskView {
            name: "eu-1".to_owned(),
            slots: WorkerSlots {
                capacity: 2,
                leased: 0,
            },
            paused: false,
            upgrade_wait: None,
            preflight: None,
            machines: Vec::new(),
            provisioning: None,
        }],
        ..DeskView::default()
    };

    let mut projects = HashMap::new();
    projects.insert("basaltbytes-usine".to_owned(), project);

    let sources = vec![TurnSourceView {
        repository: "basaltbytes/usine".to_owned(),
        revision: REVISION.to_owned(),
    }];
    let scope = ReferenceScope {
        project: Some("basaltbytes-usine"),
        repository: None,
        sources: &sources,
    };
    let catalog = ReferenceCatalog {
        overview: None,
        projects: &projects,
        projects_full: None,
        desk: Some(&desk),
        configuration: Some(&cfg),
        shows_configuration: false,
    };

    // 1. Task item #40 resolves to its task + item + running status.
    let task_40 = resolve_reference(
        &RawReference::Task {
            repository: None,
            number: 40,
        },
        scope,
        catalog,
    );
    let Some(ResolvedReference::Task(t40)) = task_40 else {
        panic!("expected Task for #40");
    };
    assert_eq!(t40.project_id, "basaltbytes-usine");
    assert_eq!(t40.number, 40);
    assert_eq!(t40.title, "Gate stalls");
    assert_eq!(t40.status_state.as_deref(), Some("Running"));
    assert_eq!(t40.status_words.as_deref(), Some("Running fix-ci"));
    assert_eq!(t40.linked_done_pr, None);

    // 2. Done issue #1321 linked to merged PR #1337 sets `linked_done_pr: Some(1337)`.
    let Some(ResolvedReference::Task(t1321)) = resolve_reference(
        &RawReference::Task {
            repository: None,
            number: 1321,
        },
        scope,
        catalog,
    ) else {
        panic!("expected Task for #1321");
    };
    assert_eq!(t1321.status_state.as_deref(), Some("Done"));
    assert_eq!(t1321.linked_done_pr, Some(1337));

    // Done PR #1337 itself has `linked_done_pr: None`.
    let Some(ResolvedReference::Task(t1337)) = resolve_reference(
        &RawReference::Task {
            repository: None,
            number: 1337,
        },
        scope,
        catalog,
    ) else {
        panic!("expected Task for #1337");
    };
    assert_eq!(t1337.linked_done_pr, None);

    // 3. Unknown number on the project's single repo falls back to ExternalIssue.
    assert_eq!(
        resolve_reference(
            &RawReference::Task {
                repository: None,
                number: 999,
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::ExternalIssue(ResolvedExternalIssueRef {
            display: "#999".to_owned(),
            url: "https://github.com/basaltbytes/usine/issues/999".to_owned(),
        }))
    );

    // Unknown repository stays unresolved (`None`).
    assert_eq!(
        resolve_reference(
            &RawReference::Task {
                repository: Some("acme/unknown".to_owned()),
                number: 999,
            },
            scope,
            catalog,
        ),
        None
    );

    // 4. Essential-mode config boundary: ONLY loops link; agents and workers NEVER link.
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "review-pr".to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Loop(ResolvedLoopRef {
            project_id: "basaltbytes-usine".to_owned(),
            name: "review-pr".to_owned(),
        }))
    );
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "basaltbytes-usine/implement".to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Loop(ResolvedLoopRef {
            project_id: "basaltbytes-usine".to_owned(),
            name: "basaltbytes-usine/implement".to_owned(),
        }))
    );
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "developer".to_owned(),
            },
            scope,
            catalog,
        ),
        None,
        "essential mode must NEVER link agent names"
    );
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "eu-1".to_owned(),
            },
            scope,
            catalog,
        ),
        None,
        "essential mode must NEVER link worker names"
    );

    // 4b. Full mode (`shows_configuration: true`) resolves both Agent and Worker names.
    let full_catalog = ReferenceCatalog {
        shows_configuration: true,
        ..catalog
    };
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "developer".to_owned(),
            },
            scope,
            full_catalog,
        ),
        Some(ResolvedReference::Agent("developer".to_owned()))
    );
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "eu-1".to_owned(),
            },
            scope,
            full_catalog,
        ),
        Some(ResolvedReference::Worker("eu-1".to_owned()))
    );

    // 5. Label lookup and Run exact/prefix/closed-page lookup.
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "ready-for-review".to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Label(ResolvedLabelRef {
            name: "ready-for-review".to_owned(),
            color_hex: Some("d93f0b".to_owned()),
        }))
    );
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "run-approve".to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Run(ResolvedRunRef {
            run_id: "run-approve".to_owned(),
            loop_name: Some("review-pr".to_owned()),
            state: Some("Waiting".to_owned()),
            project_id: Some("basaltbytes-usine".to_owned()),
        }))
    );
    // Unambiguous hex run ID prefix resolves to the board run.
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "deadbeef".to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Run(ResolvedRunRef {
            run_id: "deadbeef1234567890abcdef12345678".to_owned(),
            loop_name: Some("triage".to_owned()),
            state: Some("Failed".to_owned()),
            project_id: Some("basaltbytes-usine".to_owned()),
        }))
    );
    // Closed 32-hex run absent from board still resolves to run page in board's project.
    let older_run = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    assert_eq!(
        resolve_reference(
            &RawReference::Run {
                id: older_run.to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Run(ResolvedRunRef {
            run_id: older_run.to_owned(),
            loop_name: None,
            state: None,
            project_id: Some("basaltbytes-usine".to_owned()),
        }))
    );

    // 6. Source lines link at mounted commit, encode spaces, and block traversal/outside paths.
    assert_eq!(
        resolve_reference(
            &RawReference::Source {
                path: "/conversation/workspace/BasaltBytes/usine/docs/a b.md".to_owned(),
                start_line: 3,
                end_line: Some(9),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Source(ResolvedSourceRef {
            display: "docs/a b.md:3-9".to_owned(),
            url: format!(
                "https://github.com/basaltbytes/usine/blob/{REVISION}/docs/a%20b.md#L3-L9"
            ),
        }))
    );
    for outside in [
        "executor/src/supervisor/storage.ts",
        "acme/app/src/a.ts",
        "basaltbytes/usine/../site/a.ts",
        "basaltbytes/usine/",
    ] {
        assert_eq!(
            resolve_reference(
                &RawReference::Source {
                    path: outside.to_owned(),
                    start_line: 1,
                    end_line: None,
                },
                scope,
                catalog,
            ),
            None,
            "expected outside/unsafe source `{outside}` to stay unresolved"
        );
    }
}

#[test]
fn disambiguates_multi_repo_tasks_and_uses_desk_stall_and_overview_loops() {
    let mut project = sample_project();
    project.repositories = vec!["basaltbytes/usine".to_owned(), "acme/web".to_owned()];

    let acme_task = BoardTaskView {
        item_key: "acme/web#7".to_owned(),
        kind: "issue".to_owned(),
        number: 7,
        title: "Port the reader".to_owned(),
        url: "https://github.com/acme/web/issues/7".to_owned(),
        state: "issue-open".to_owned(),
        repository: "acme/web".to_owned(),
        labels: Vec::new(),
        items: vec![
            item_link("acme/web", "issue", 40, "issue-open", "Acme #40"),
            item_link("acme/web", "issue", 7, "issue-open", "Port the reader"),
        ],
        pull_request: None,
        run_count: 1,
        attempt_count: 1,
        run_context: Vec::new(),
        loop_states: Vec::new(),
        run: Some(sample_run("run-web", "web/implement", "Succeeded")),
        openings: Vec::new(),
        needs_you: false,
        conflicting: false,
        loops: Vec::new(),
        usage: UsageSummary::default(),
        can: None,
    };
    if let BoardLaneView::WritableBoardLane { items, .. } = &mut project.board.lanes[0] {
        items.push(acme_task);
    }

    let overview = FactoryOverview::Ready {
        identities: Vec::new(),
        projects: vec![project],
        loops: vec![LoopView {
            name: "basaltbytes-usine/triage".to_owned(),
            trigger: "issue".to_owned(),
            agent: "developer".to_owned(),
            paused: false,
            can: None,
        }],
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    };
    let desk = DeskView {
        not_moving: vec![StalledItemView {
            repository: "acme/web".to_owned(),
            loop_name: "web/review".to_owned(),
            item: item_link("acme/web", "issue", 7, "issue-open", "Port the reader"),
            reason: StallReasonView::LoopPaused,
            action: None,
        }],
        ..DeskView::default()
    };

    let empty_projects = HashMap::new();
    let catalog = ReferenceCatalog {
        overview: Some(&overview),
        projects: &empty_projects,
        projects_full: None,
        desk: Some(&desk),
        configuration: None,
        shows_configuration: false,
    };
    let scope = ReferenceScope {
        project: Some("basaltbytes-usine"),
        repository: None,
        sources: &[],
    };

    // #40 exists in both repositories -> ambiguous without repo scope -> None.
    assert_eq!(
        resolve_reference(
            &RawReference::Task {
                repository: None,
                number: 40,
            },
            scope,
            catalog,
        ),
        None
    );

    // Explicit repository resolves unambiguously even in an instance-scoped conversation!
    let instance_scope = ReferenceScope {
        project: None,
        repository: None,
        sources: &[],
    };
    let Some(ResolvedReference::Task(acme_40)) = resolve_reference(
        &RawReference::Task {
            repository: Some("acme/web".to_owned()),
            number: 40,
        },
        instance_scope,
        catalog,
    ) else {
        panic!("expected acme/web#40 to resolve from overview");
    };
    assert_eq!(acme_40.repository, "acme/web");
    assert_eq!(acme_40.status_state.as_deref(), Some("paused"));
    assert_eq!(acme_40.status_words.as_deref(), Some("web/review paused"));

    let mut waiting = desk.not_moving[0].clone();
    waiting.loop_name = "web/implement".to_owned();
    waiting.reason = StallReasonView::BehindRun {
        run_id: "run-triage".to_owned(),
        loop_name: "web/triage".to_owned(),
    };
    let mut busy_desk = desk.clone();
    busy_desk.not_moving.push(waiting);
    let Some(ResolvedReference::Task(pending)) = resolve_reference(
        &RawReference::Task {
            repository: Some("acme/web".to_owned()),
            number: 40,
        },
        instance_scope,
        ReferenceCatalog {
            desk: Some(&busy_desk),
            ..catalog
        },
    ) else {
        panic!("expected acme/web#40 to resolve while waiting for another run");
    };
    assert_eq!(pending.status_state.as_deref(), Some("Pending"));
    assert_eq!(
        pending.status_words.as_deref(),
        Some("Waiting for web/triage to finish on this item")
    );

    // #7 exists only in acme/web, so basaltbytes/usine#7 falls back to ExternalIssue.
    assert_eq!(
        resolve_reference(
            &RawReference::Task {
                repository: Some("basaltbytes/usine".to_owned()),
                number: 7,
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::ExternalIssue(ResolvedExternalIssueRef {
            display: "basaltbytes/usine#7".to_owned(),
            url: "https://github.com/basaltbytes/usine/issues/7".to_owned(),
        }))
    );

    // When `configuration` is None, loops from `overview.loops` still resolve.
    assert_eq!(
        resolve_reference(
            &RawReference::Name {
                value: "basaltbytes-usine/triage".to_owned(),
            },
            scope,
            catalog,
        ),
        Some(ResolvedReference::Loop(ResolvedLoopRef {
            project_id: "basaltbytes-usine".to_owned(),
            name: "basaltbytes-usine/triage".to_owned(),
        }))
    );
}
