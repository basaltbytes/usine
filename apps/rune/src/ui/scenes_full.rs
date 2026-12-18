//! Deterministic headless UI scenes (part 3): full-mode statistics, settings, agents, workers,
//! access control, configuration revision history, members, and API tokens.

use rune::TextEdit;
use serde_json::{Value, json};
use usine_rune_core::api::types::{
    AgentBrain, AgentConfigSummary, AgentModelsView, AgentStatisticsView, AttemptCountView,
    BrainStatisticsView, BrandMark, Can, ConfigFileError, ConfigLaneSourceView, ConfigLaneView,
    ConfigProblem, ConfigProjectView, ConfigurationCapabilitiesView, ConfigurationEntityKey,
    ConfigurationEntityView, ConfigurationRevisionChange, ConfigurationRevisionSummary,
    ConfigurationRevisionView, ConfigurationView, ContainerLimitsView, ContainerView,
    CostSummaryView, DeclaredLabelView, DurationSummaryView, FactoryOverview,
    GatewayView, GitHubIdentityView, GrantRevocationView, HarnessPreflightView,
    HarnessPresentationView, InstanceSettingsView, InstanceTokenView, InvalidAgentView,
    LabelStateView, LoopFileView, LoopRunTimeView, LoopShareView, LoopStatisticsView,
    MachineStartsView, MachineView, MarkDarkVariant, MarkDrawing, MarkFill, MarkPath, MemberView,
    Message, ModelOutcomeView, NeedsAttentionPeriodView, NeedsAttentionView, OutcomeCountsView,
    PermissionGrant, PermissionRequestView, PermissionScope, PluginCan, PluginFactoryEventView,
    PluginManifestView, PluginOperationView, PluginPreflightFindingView, PluginPreflightView,
    PluginSecretView, PluginStreamView, PluginUseView, PluginView, PluginsView, PoolTokensView,
    PreflightCheckView, ProviderAccepts, ProviderEntryView, ProviderLoginView, ProviderStatusView,
    ProviderTargetView, ProvisioningPauseView, RemovedWorkerView, RepositoryConfigView,
    RepositoryLabelView, RepositoryLaneConfigView, RepositoryLaneSourceView, RequestActorView,
    ResumeCommandView, RoleBindingView, RunStatisticsView, StandingGrantView, StatisticsView,
    StatisticsWindow, SupervisorSettingsView, TaskCostView, TaskDoneView, TaskPeriodView,
    TaskTimeView, TaskTokensView, ThroughputPeriodView, TracingSettingsView, UpgradeOutcomeView,
    UpgradeView, UsageSummaryView, WorkerConfigurationView, WorkerQueueWaitView, WorkerSlots,
    WorkerUtilizationView, WorkersResponse,
};

use crate::state::{AppState, Route, StatisticsBreakdownTab};
use crate::ui::scenes::seed_ready_base;

/// Deterministic anchor instant (`2026-12-10T18:00:00Z`) used across full-mode scenes.
const SCENE_NOW_MS: i64 = 1_796_925_600_000;

fn demo_brand_mark(color: &str) -> BrandMark {
    BrandMark {
        light: MarkDrawing {
            view_box: [0.0, 0.0, 16.0, 16.0],
            paths: vec![MarkPath {
                d: "M8 1 L9.6 5.6 L14.5 4.5 L11.2 8 L14.5 11.5 L9.6 10.4 L8 15 L6.4 10.4 L1.5 11.5 L4.8 8 L1.5 4.5 L6.4 5.6 Z"
                    .to_owned(),
                fill: MarkFill::Color(color.to_owned()),
                opacity: 1.0,
                fill_rule: "nonzero".to_owned(),
            }],
        },
        dark: MarkDarkVariant::Mode("light".to_owned()),
    }
}

fn demo_capabilities() -> ConfigurationCapabilitiesView {
    ConfigurationCapabilitiesView {
        harnesses: vec!["primary-harness".to_owned(), "fast-harness".to_owned()],
        harness_details: vec![
            HarnessPresentationView {
                id: "primary-harness".to_owned(),
                label: "Primary Harness".to_owned(),
                mark: Some(demo_brand_mark("#89b4fa")),
                handoff: Some(ResumeCommandView {
                    command: "primary-agent --resume {session}".to_owned(),
                    home_variable: None,
                    gateway: false,
                }),
                own_tools: Some("read-only".to_owned()),
            },
            HarnessPresentationView {
                id: "fast-harness".to_owned(),
                label: "Fast Harness".to_owned(),
                mark: Some(demo_brand_mark("#a6e3a1")),
                handoff: Some(ResumeCommandView {
                    command: "fast-agent --attach {session}".to_owned(),
                    home_variable: None,
                    gateway: true,
                }),
                own_tools: Some("all".to_owned()),
            },
        ],
        supervisor_harnesses: vec!["primary-harness".to_owned(), "fast-harness".to_owned()],
        efforts: vec![
            "off".to_owned(),
            "minimal".to_owned(),
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
            "max".to_owned(),
        ],
        pools: Vec::new(),
        streams: Vec::new(),
        form_kinds: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    }
}

fn demo_workers() -> WorkersResponse {
    WorkersResponse {
        workers: vec![
            WorkerConfigurationView {
                name: "local-worker".to_owned(),
                kind: "local".to_owned(),
                max_concurrent_attempts: 4,
                paused: false,
                destination: None,
                port: None,
                identity_file: None,
                root: None,
                gateway: None,
                container: None,
                container_limits: None,
                provisioner: None,
                machines: Vec::new(),
                provisioning: None,
                slots: Some(WorkerSlots {
                    capacity: 4,
                    leased: 1,
                }),
                prerequisites: Some(PreflightCheckView::Passed {
                    checked_at: "2026-12-10T17:52:00Z".to_owned(),
                }),
                preflight_running: false,
                harnesses: vec![
                    HarnessPreflightView {
                        harness: "primary-harness".to_owned(),
                        check: PreflightCheckView::Passed {
                            checked_at: "2026-12-10T17:52:00Z".to_owned(),
                        },
                    },
                    HarnessPreflightView {
                        harness: "fast-harness".to_owned(),
                        check: PreflightCheckView::Passed {
                            checked_at: "2026-12-10T17:52:00Z".to_owned(),
                        },
                    },
                ],
                findings: Vec::new(),
                can: None,
            },
            WorkerConfigurationView {
                name: "eu-hetzner-1".to_owned(),
                kind: "ssh".to_owned(),
                max_concurrent_attempts: 6,
                paused: false,
                destination: Some("usine@worker-eu-1.internal".to_owned()),
                port: Some(22),
                identity_file: Some("~/.ssh/usine_ed25519".to_owned()),
                root: Some("/var/lib/usine".to_owned()),
                gateway: Some(GatewayView {
                    domain: "gw.usine.internal".to_owned(),
                    destination: "gateway@gw.usine.internal".to_owned(),
                    admin_port: 8443,
                    admin_token_env: "USINE_GATEWAY_TOKEN".to_owned(),
                    llm_providers: vec!["primary-provider".to_owned()],
                }),
                container: Some(ContainerView {
                    image: Some("ghcr.io/acme/usine-runner:2026.12".to_owned()),
                    cpus: Some(4.0),
                    memory_mib: Some(8192),
                    pids: Some(1024),
                    shm_size_mib: Some(512),
                    tmpfs_size_mib: Some(1024),
                }),
                container_limits: Some(ContainerLimitsView {
                    cpus: 4.0,
                    memory_mib: 8192,
                    pids: 1024,
                    shm_size_mib: Some(512),
                    tmpfs_size_mib: Some(1024),
                }),
                provisioner: Some(json!({
                    "_tag": "hetzner",
                    "serverType": "cpx41",
                    "location": "fsn1",
                    "image": "ubuntu-24.04",
                    "tokenEnv": "HCLOUD_TOKEN"
                })),
                machines: vec![
                    MachineView {
                        worker: "eu-hetzner-1".to_owned(),
                        provider: "hetzner".to_owned(),
                        state: "running".to_owned(),
                        id: Some("hcloud-94821".to_owned()),
                        run_id: Some("run-142".to_owned()),
                        attempt_id: Some("att-142-2".to_owned()),
                        since: "2026-12-10T17:44:00Z".to_owned(),
                        attempts: 3,
                    },
                    MachineView {
                        worker: "eu-hetzner-1".to_owned(),
                        provider: "hetzner".to_owned(),
                        state: "creating".to_owned(),
                        id: Some("hcloud-94829".to_owned()),
                        run_id: Some("run-151".to_owned()),
                        attempt_id: Some("att-151-1".to_owned()),
                        since: "2026-12-10T17:58:10Z".to_owned(),
                        attempts: 1,
                    },
                ],
                provisioning: Some(ProvisioningPauseView {
                    reason: "QuotaLimit".to_owned(),
                    message: "Regional capacity temporarily saturated in fsn1; next launch retries automatically."
                        .to_owned(),
                    failures: 2,
                    failed_at: "2026-12-10T17:55:00Z".to_owned(),
                    retry_at: "2026-12-10T18:05:00Z".to_owned(),
                    blocked: false,
                }),
                slots: Some(WorkerSlots {
                    capacity: 6,
                    leased: 2,
                }),
                prerequisites: Some(PreflightCheckView::Degraded {
                    checked_at: "2026-12-10T17:49:00Z".to_owned(),
                    message: "Container image cache is 86% full on /var/lib/docker.".to_owned(),
                }),
                preflight_running: false,
                harnesses: vec![
                    HarnessPreflightView {
                        harness: "primary-harness".to_owned(),
                        check: PreflightCheckView::Passed {
                            checked_at: "2026-12-10T17:49:00Z".to_owned(),
                        },
                    },
                    HarnessPreflightView {
                        harness: "fast-harness".to_owned(),
                        check: PreflightCheckView::Degraded {
                            checked_at: "2026-12-10T17:49:00Z".to_owned(),
                            message: "Gateway token expires in 3 days.".to_owned(),
                        },
                    },
                ],
                findings: vec![
                    "Disk usage on /var/lib/docker crossed 85%; prune unused attempt layers."
                        .to_owned(),
                    "Regional capacity fallback enabled after 2 recent Hetzner creation retries."
                        .to_owned(),
                ],
                can: None,
            },
            WorkerConfigurationView {
                name: "edge-sandbox-1".to_owned(),
                kind: "cloudflare".to_owned(),
                max_concurrent_attempts: 8,
                paused: false,
                destination: None,
                port: None,
                identity_file: None,
                root: None,
                gateway: None,
                container: None,
                container_limits: None,
                provisioner: Some(json!({
                    "_tag": "cloudflare",
                    "instanceType": "standard-2"
                })),
                machines: Vec::new(),
                provisioning: None,
                slots: Some(WorkerSlots {
                    capacity: 8,
                    leased: 0,
                }),
                prerequisites: Some(PreflightCheckView::Failed {
                    checked_at: "2026-12-10T17:41:00Z".to_owned(),
                    capability: Some("sandbox-binding".to_owned()),
                    message: "Missing CLOUDFLARE_API_TOKEN in orchestrator environment.".to_owned(),
                }),
                preflight_running: false,
                harnesses: vec![HarnessPreflightView {
                    harness: "fast-harness".to_owned(),
                    check: PreflightCheckView::Deferred {
                        checked_at: "2026-12-10T17:41:00Z".to_owned(),
                        message: "Skipped until worker prerequisites pass.".to_owned(),
                    },
                }],
                findings: vec![
                    "Set CLOUDFLARE_API_TOKEN and re-run preflight to enable edge sandboxes."
                        .to_owned(),
                ],
                can: None,
            },
        ],
        removed_workers: vec![RemovedWorkerView {
            name: "old-build-box".to_owned(),
            running: 1,
        }],
    }
}

fn demo_members() -> Vec<MemberView> {
    vec![
        MemberView {
            id: 1001,
            login: "operator".to_owned(),
            added_at: 1_791_000_000_000,
            added_by: "system".to_owned(),
            personal_identity: None,
        },
        MemberView {
            id: 1002,
            login: "grace".to_owned(),
            added_at: 1_793_500_000_000,
            added_by: "operator".to_owned(),
            personal_identity: None,
        },
        MemberView {
            id: 1003,
            login: "sam".to_owned(),
            added_at: 1_795_800_000_000,
            added_by: "operator".to_owned(),
            personal_identity: None,
        },
    ]
}

fn demo_configuration() -> ConfigurationView {
    let workers = demo_workers();
    ConfigurationView {
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            repositories: vec!["acme/core".to_owned(), "acme/cli".to_owned()],
            lanes: vec![
                ConfigLaneView {
                    name: "Ready".to_owned(),
                    sources: vec![ConfigLaneSourceView::Label {
                        label: "ready".to_owned(),
                    }],
                },
                ConfigLaneView {
                    name: "Working".to_owned(),
                    sources: vec![ConfigLaneSourceView::Label {
                        label: "working".to_owned(),
                    }],
                },
                ConfigLaneView {
                    name: "Reviewing".to_owned(),
                    sources: vec![ConfigLaneSourceView::Label {
                        label: "review".to_owned(),
                    }],
                },
                ConfigLaneView {
                    name: "Closed".to_owned(),
                    sources: vec![ConfigLaneSourceView::State {
                        state: "issue-closed".to_owned(),
                    }],
                },
            ],
            labels: vec![
                DeclaredLabelView {
                    name: "ready".to_owned(),
                    color: Some("a6e3a1".to_owned()),
                    description: Some("Queued for automated implementation".to_owned()),
                },
                DeclaredLabelView {
                    name: "working".to_owned(),
                    color: Some("89b4fa".to_owned()),
                    description: Some("Active agent run in progress".to_owned()),
                },
                DeclaredLabelView {
                    name: "review".to_owned(),
                    color: Some("cba6f7".to_owned()),
                    description: Some("Ready for automated code review".to_owned()),
                },
                DeclaredLabelView {
                    name: "changes-requested".to_owned(),
                    color: Some("fab387".to_owned()),
                    description: Some("Follow-up edits requested on pull request".to_owned()),
                },
            ],
            release_branches: vec!["main".to_owned(), "release/*".to_owned()],
        }],
        rules: Vec::new(),
        supervisor_event_turns_today: 0,
        bindings: vec![
            RoleBindingView {
                name: "operator-admin".to_owned(),
                member: 1001,
                role: "admin".to_owned(),
                scope: PermissionScope::Instance,
            },
            RoleBindingView {
                name: "grace-core-maintainer".to_owned(),
                member: 1002,
                role: "maintainer".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            },
            RoleBindingView {
                name: "sam-core-operator".to_owned(),
                member: 1003,
                role: "operator".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            },
            RoleBindingView {
                name: "grace-instance-viewer".to_owned(),
                member: 1002,
                role: "viewer".to_owned(),
                scope: PermissionScope::Instance,
            },
        ],
        loops: vec![
            LoopFileView {
                name: "core/implement".to_owned(),
                file: "loops/core/implement.md".to_owned(),
                stream: "issues".to_owned(),
                item: None,
                condition: None,
                label: vec!["ready".to_owned()],
                without: vec!["blocked".to_owned()],
                settings: serde_json::Map::new(),
                backfill: None,
                cron: None,
                time_zone: None,
                selector: None,
                repositories: vec!["acme/core".to_owned(), "acme/cli".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "write".to_owned(),
                priority: None,
                check: None,
                step: "implement".to_owned(),
                agent: "coding-agent".to_owned(),
                prompt: "Implement the issue thoroughly with focused regression tests.".to_owned(),
                paused: false,
                labels: None,
                undeclared_labels: Vec::new(),
                undeclared_label_changes: Vec::new(),
                can: None,
            },
            LoopFileView {
                name: "core/review".to_owned(),
                file: "loops/core/review.md".to_owned(),
                stream: "pull-requests".to_owned(),
                item: None,
                condition: None,
                label: vec!["review".to_owned()],
                without: Vec::new(),
                settings: serde_json::Map::new(),
                backfill: None,
                cron: None,
                time_zone: None,
                selector: None,
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 2,
                permissions: "read".to_owned(),
                priority: None,
                check: None,
                step: "review".to_owned(),
                agent: "reviewer-agent".to_owned(),
                prompt: "Audit the diff against domain invariants and test coverage.".to_owned(),
                paused: false,
                labels: None,
                undeclared_labels: Vec::new(),
                undeclared_label_changes: Vec::new(),
                can: None,
            },
            LoopFileView {
                name: "core/triage".to_owned(),
                file: "loops/core/triage.md".to_owned(),
                stream: "issues".to_owned(),
                item: None,
                condition: None,
                label: vec!["triage".to_owned()],
                without: Vec::new(),
                settings: serde_json::Map::new(),
                backfill: None,
                cron: None,
                time_zone: None,
                selector: None,
                repositories: vec!["acme/core".to_owned()],
                approval: "first".to_owned(),
                max_cycles: 1,
                permissions: "read".to_owned(),
                priority: None,
                check: None,
                step: "triage".to_owned(),
                agent: "triage-agent".to_owned(),
                prompt: "Classify new issues and propose concrete reproduction steps.".to_owned(),
                paused: false,
                labels: None,
                undeclared_labels: Vec::new(),
                undeclared_label_changes: Vec::new(),
                can: None,
            },
        ],
        quarantined_loops: Vec::new(),
        agents: vec![
            AgentConfigSummary {
                name: "coding-agent".to_owned(),
                file: "agents/coding-agent.md".to_owned(),
                harness: "primary-harness".to_owned(),
                model: "primary-model-v2".to_owned(),
                effort: "high".to_owned(),
                persona: "Implement changes cleanly, verify every invariant, and keep diffs focused."
                    .to_owned(),
                loops: vec!["core/implement".to_owned()],
            },
            AgentConfigSummary {
                name: "reviewer-agent".to_owned(),
                file: "agents/reviewer-agent.md".to_owned(),
                harness: "primary-harness".to_owned(),
                model: "primary-model-v2".to_owned(),
                effort: "medium".to_owned(),
                persona: "Review pull requests for concurrency bugs, regressions, and API drift."
                    .to_owned(),
                loops: vec!["core/review".to_owned()],
            },
            AgentConfigSummary {
                name: "triage-agent".to_owned(),
                file: "agents/triage-agent.md".to_owned(),
                harness: "fast-harness".to_owned(),
                model: "fast-model-v1".to_owned(),
                effort: "low".to_owned(),
                persona: "Summarize incoming issues, detect duplicates, and attach severity labels."
                    .to_owned(),
                loops: vec!["core/triage".to_owned()],
            },
        ],
        invalid_agents: vec![InvalidAgentView {
            name: "legacy-agent".to_owned(),
            file: "agents/legacy-agent.md".to_owned(),
            error: ConfigFileError {
                tag: "AgentValidationError".to_owned(),
                file: "agents/legacy-agent.md".to_owned(),
                stage: "parse".to_owned(),
                expression: None,
                message: "Unknown effort level 'ultra' in frontmatter; expected one of off, minimal, low, medium, high, max."
                    .to_owned(),
                details: vec![ConfigProblem {
                    path: vec![json!("effort")],
                    message: "Expected a supported effort value".to_owned(),
                    expression: None,
                    position: None,
                }],
            },
        }],
        workers: workers.workers,
        removed_workers: workers.removed_workers,
        repositories: vec![
            RepositoryConfigView {
                name: "acme/core".to_owned(),
                tags: vec!["backend".to_owned(), "rust".to_owned()],
                lanes: vec![RepositoryLaneConfigView {
                    name: "Ready".to_owned(),
                    sources: vec![RepositoryLaneSourceView::Label {
                        label: LabelStateView {
                            name: "ready".to_owned(),
                            on_github: Some(true),
                            color: Some("a6e3a1".to_owned()),
                            description: Some("Queued for implementation".to_owned()),
                            declared: true,
                            failure: None,
                        },
                    }],
                }],
                declared_labels: vec![LabelStateView {
                    name: "ready".to_owned(),
                    on_github: Some(true),
                    color: Some("a6e3a1".to_owned()),
                    description: Some("Queued for implementation".to_owned()),
                    declared: true,
                    failure: None,
                }],
                loops: vec!["core/implement".to_owned(), "core/review".to_owned()],
            },
            RepositoryConfigView {
                name: "acme/cli".to_owned(),
                tags: vec!["cli".to_owned()],
                lanes: Vec::new(),
                declared_labels: Vec::new(),
                loops: vec!["core/implement".to_owned()],
            },
            RepositoryConfigView {
                name: "acme/sandbox-tools".to_owned(),
                tags: vec!["tools".to_owned()],
                lanes: Vec::new(),
                declared_labels: Vec::new(),
                loops: Vec::new(),
            },
        ],
        settings: Some(InstanceSettingsView {
            ci_poll_interval: Some(45),
            poll_interval: None,
            max_children: 8,
            max_attempt_minutes: Some(45),
            max_attempt_tokens: Some(400_000),
            max_background_wait_minutes: Some(15),
            allow_usage_credits: false,
            output_retention_days: Some(30),
            web_pages: "all".to_owned(),
            supervisor_placement: Some("local".to_owned()),
            supervisor: Some(SupervisorSettingsView {
                harness: "primary-harness".to_owned(),
                model: "primary-model-v2".to_owned(),
                effort: "medium".to_owned(),
                own_tools: Some("read-only".to_owned()),
                unavailable: None,
            }),
            operator: Some("operator".to_owned()),
            webhooks: None,
            webhooks_public_url: None,
            last_hint_at: Some("2026-12-10T17:58:00Z".to_owned()),
            tracing: Some(TracingSettingsView {
                otlp_url: "http://127.0.0.1:4318/v1/traces".to_owned(),
                service_name: "usine-orchestrator".to_owned(),
            }),
        }),
    }
}

fn demo_statistics_view() -> StatisticsView {
    StatisticsView {
        window: StatisticsWindow::Days30,
        from: "2026-11-11T00:00:00.000Z".to_owned(),
        to: "2026-12-10T18:00:00.000Z".to_owned(),
        bucket: "day".to_owned(),
        loops: vec![
            "core/implement".to_owned(),
            "core/review".to_owned(),
            "core/triage".to_owned(),
        ],
        tasks: vec![
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 118,
                merged_at: "2026-12-04T11:20:00.000Z".to_owned(),
                duration_millis: 410_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 120,
                merged_at: "2026-12-04T16:45:00.000Z".to_owned(),
                duration_millis: 520_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 122,
                merged_at: "2026-12-05T10:15:00.000Z".to_owned(),
                duration_millis: 315_000,
            },
            TaskDoneView {
                repository: "acme/cli".to_owned(),
                number: 41,
                merged_at: "2026-12-05T15:30:00.000Z".to_owned(),
                duration_millis: 690_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 125,
                merged_at: "2026-12-06T09:50:00.000Z".to_owned(),
                duration_millis: 280_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 127,
                merged_at: "2026-12-06T18:10:00.000Z".to_owned(),
                duration_millis: 465_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 129,
                merged_at: "2026-12-07T12:00:00.000Z".to_owned(),
                duration_millis: 360_000,
            },
            TaskDoneView {
                repository: "acme/cli".to_owned(),
                number: 44,
                merged_at: "2026-12-07T17:40:00.000Z".to_owned(),
                duration_millis: 810_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 132,
                merged_at: "2026-12-08T10:25:00.000Z".to_owned(),
                duration_millis: 340_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 134,
                merged_at: "2026-12-08T16:05:00.000Z".to_owned(),
                duration_millis: 495_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 136,
                merged_at: "2026-12-09T11:15:00.000Z".to_owned(),
                duration_millis: 265_000,
            },
            TaskDoneView {
                repository: "acme/cli".to_owned(),
                number: 47,
                merged_at: "2026-12-09T14:55:00.000Z".to_owned(),
                duration_millis: 590_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 138,
                merged_at: "2026-12-10T10:30:00.000Z".to_owned(),
                duration_millis: 385_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 140,
                merged_at: "2026-12-10T15:20:00.000Z".to_owned(),
                duration_millis: 440_000,
            },
        ],
        median_millis: Some(425_000),
        periods: vec![
            TaskPeriodView {
                start: "2026-12-04".to_owned(),
                tasks: 2,
                median_millis: Some(465_000),
                first_time_right: 1,
                operator_actions: 1,
            },
            TaskPeriodView {
                start: "2026-12-05".to_owned(),
                tasks: 2,
                median_millis: Some(502_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-06".to_owned(),
                tasks: 2,
                median_millis: Some(372_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-07".to_owned(),
                tasks: 2,
                median_millis: Some(585_000),
                first_time_right: 1,
                operator_actions: 1,
            },
            TaskPeriodView {
                start: "2026-12-08".to_owned(),
                tasks: 2,
                median_millis: Some(417_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-09".to_owned(),
                tasks: 2,
                median_millis: Some(427_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-10".to_owned(),
                tasks: 2,
                median_millis: Some(412_500),
                first_time_right: 2,
                operator_actions: 0,
            },
        ],
        first_time_right: 12,
        memory_kills: 1,
        memory_kill_attempts: 1,
        repeated_memory_kill_attempts: 0,
        operator_actions: 2,
        time: Some(TaskTimeView {
            tasks: 14,
            loops: vec![
                LoopShareView {
                    loop_name: "core/implement".to_owned(),
                    share: 0.56,
                },
                LoopShareView {
                    loop_name: "core/review".to_owned(),
                    share: 0.21,
                },
                LoopShareView {
                    loop_name: "core/triage".to_owned(),
                    share: 0.08,
                },
            ],
            waiting: 0.15,
            runs: vec![
                LoopRunTimeView {
                    loop_name: "core/implement".to_owned(),
                    runs: 14,
                    median_millis: 242_000,
                },
                LoopRunTimeView {
                    loop_name: "core/review".to_owned(),
                    runs: 14,
                    median_millis: 91_000,
                },
                LoopRunTimeView {
                    loop_name: "core/triage".to_owned(),
                    runs: 9,
                    median_millis: 34_000,
                },
            ],
        }),
        tokens: Some(TaskTokensView {
            tasks: 14,
            median_tokens: 68_400,
            loops: vec![
                LoopShareView {
                    loop_name: "core/implement".to_owned(),
                    share: 0.67,
                },
                LoopShareView {
                    loop_name: "core/review".to_owned(),
                    share: 0.25,
                },
                LoopShareView {
                    loop_name: "core/triage".to_owned(),
                    share: 0.08,
                },
            ],
            cost: Some(TaskCostView {
                tasks: 14,
                median_usd: 0.58,
                estimate: false,
            }),
        }),
        untimed: None,
        unmetered: 0,
        agents: vec![
            AgentModelsView {
                agent: "coding-agent".to_owned(),
                tasks: 14,
                opened: 15,
                models: vec![
                    ModelOutcomeView {
                        harness: "primary-harness".to_owned(),
                        model: "primary-model-v2".to_owned(),
                        tasks: 10,
                        mixed: 1,
                        first_time_right: 9,
                        median_rounds: 1.0,
                        median_millis: 395_000,
                        metered: 10,
                        median_tokens: 64_200.into(),
                        cost: Some(TaskCostView {
                            tasks: 10,
                            median_usd: 0.54,
                            estimate: false,
                        }),
                    },
                    ModelOutcomeView {
                        harness: "fast-harness".to_owned(),
                        model: "fast-model-v1".to_owned(),
                        tasks: 4,
                        mixed: 0,
                        first_time_right: 3,
                        median_rounds: 1.5,
                        median_millis: 480_000,
                        metered: 4,
                        median_tokens: 79_500.into(),
                        cost: Some(TaskCostView {
                            tasks: 4,
                            median_usd: 0.31,
                            estimate: true,
                        }),
                    },
                ],
            },
            AgentModelsView {
                agent: "reviewer-agent".to_owned(),
                tasks: 14,
                opened: 14,
                models: vec![ModelOutcomeView {
                    harness: "primary-harness".to_owned(),
                    model: "primary-model-v2".to_owned(),
                    tasks: 14,
                    mixed: 0,
                    first_time_right: 13,
                    median_rounds: 1.0,
                    median_millis: 94_000,
                    metered: 14,
                    median_tokens: 21_400.into(),
                    cost: Some(TaskCostView {
                        tasks: 14,
                        median_usd: 0.19,
                        estimate: false,
                    }),
                }],
            },
        ],
    }
}

fn demo_run_statistics_view() -> RunStatisticsView {
    RunStatisticsView {
        window: StatisticsWindow::Days30,
        from: "2026-11-11T00:00:00.000Z".to_owned(),
        to: "2026-12-10T18:00:00.000Z".to_owned(),
        bucket: "day".to_owned(),
        runs: OutcomeCountsView {
            succeeded: 37,
            failed: 4,
            canceled: 1,
        },
        run_time: Some(DurationSummaryView {
            count: 42,
            median_millis: 186_000,
        }),
        attempt_time: Some(DurationSummaryView {
            count: 47,
            median_millis: 152_000,
        }),
        unmeasured_attempts: 0,
        throughput: vec![
            ThroughputPeriodView {
                start: "2026-12-06".to_owned(),
                succeeded: 6,
                failed: 1,
                canceled: 0,
            },
            ThroughputPeriodView {
                start: "2026-12-07".to_owned(),
                succeeded: 7,
                failed: 1,
                canceled: 1,
            },
            ThroughputPeriodView {
                start: "2026-12-08".to_owned(),
                succeeded: 8,
                failed: 1,
                canceled: 0,
            },
            ThroughputPeriodView {
                start: "2026-12-09".to_owned(),
                succeeded: 9,
                failed: 0,
                canceled: 0,
            },
            ThroughputPeriodView {
                start: "2026-12-10".to_owned(),
                succeeded: 7,
                failed: 1,
                canceled: 0,
            },
        ],
        loops: vec![
            LoopStatisticsView {
                loop_name: "core/implement".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 3,
                    canceled: 1,
                },
                time: Some(DurationSummaryView {
                    count: 18,
                    median_millis: 242_000,
                }),
                usage: UsageSummaryView {
                    measured: 18,
                    tokens: 1_240_000,
                    mean_tokens: Some(68_888),
                    pools: vec![PoolTokensView {
                        pool: "primary-pool".to_owned(),
                        label: "Primary pool".to_owned(),
                        tokens: 1_240_000,
                    }],
                    cost: Some(CostSummaryView {
                        usd: 10.42,
                        mean_usd: 0.58,
                        estimate: false,
                        priced: 18,
                    }),
                },
            },
            LoopStatisticsView {
                loop_name: "core/review".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 15,
                    median_millis: 91_000,
                }),
                usage: UsageSummaryView {
                    measured: 15,
                    tokens: 342_000,
                    mean_tokens: Some(22_800),
                    pools: vec![PoolTokensView {
                        pool: "primary-pool".to_owned(),
                        label: "Primary pool".to_owned(),
                        tokens: 342_000,
                    }],
                    cost: Some(CostSummaryView {
                        usd: 2.85,
                        mean_usd: 0.19,
                        estimate: false,
                        priced: 15,
                    }),
                },
            },
            LoopStatisticsView {
                loop_name: "core/triage".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 0,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 9,
                    median_millis: 34_000,
                }),
                usage: UsageSummaryView {
                    measured: 9,
                    tokens: 84_000,
                    mean_tokens: Some(9_333),
                    pools: vec![PoolTokensView {
                        pool: "fast-pool".to_owned(),
                        label: "Fast pool".to_owned(),
                        tokens: 84_000,
                    }],
                    cost: Some(CostSummaryView {
                        usd: 0.48,
                        mean_usd: 0.05,
                        estimate: true,
                        priced: 9,
                    }),
                },
            },
        ],
        agents: vec![
            AgentStatisticsView {
                agent: "coding-agent".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 3,
                    canceled: 1,
                },
                time: Some(DurationSummaryView {
                    count: 18,
                    median_millis: 242_000,
                }),
                usage: UsageSummaryView {
                    measured: 18,
                    tokens: 1_240_000,
                    mean_tokens: Some(68_888),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 10.42,
                        mean_usd: 0.58,
                        estimate: false,
                        priced: 18,
                    }),
                },
            },
            AgentStatisticsView {
                agent: "reviewer-agent".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 15,
                    median_millis: 91_000,
                }),
                usage: UsageSummaryView {
                    measured: 15,
                    tokens: 342_000,
                    mean_tokens: Some(22_800),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 2.85,
                        mean_usd: 0.19,
                        estimate: false,
                        priced: 15,
                    }),
                },
            },
        ],
        brains: vec![
            BrainStatisticsView {
                brain: AgentBrain {
                    harness: "primary-harness".to_owned(),
                    model: "primary-model-v2".to_owned(),
                    effort: "high".to_owned(),
                },
                outcomes: OutcomeCountsView {
                    succeeded: 28,
                    failed: 3,
                    canceled: 1,
                },
                time: Some(DurationSummaryView {
                    count: 32,
                    median_millis: 175_000,
                }),
                usage: UsageSummaryView {
                    measured: 32,
                    tokens: 1_450_000,
                    mean_tokens: Some(45_312),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 12.10,
                        mean_usd: 0.38,
                        estimate: false,
                        priced: 32,
                    }),
                },
            },
            BrainStatisticsView {
                brain: AgentBrain {
                    harness: "fast-harness".to_owned(),
                    model: "fast-model-v1".to_owned(),
                    effort: "low".to_owned(),
                },
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 48_000,
                }),
                usage: UsageSummaryView {
                    measured: 10,
                    tokens: 216_000,
                    mean_tokens: Some(21_600),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 1.65,
                        mean_usd: 0.16,
                        estimate: true,
                        priced: 10,
                    }),
                },
            },
        ],
        queue_wait: vec![
            WorkerQueueWaitView {
                worker: "local-worker".to_owned(),
                wait: DurationSummaryView {
                    count: 28,
                    median_millis: 1_200,
                },
            },
            WorkerQueueWaitView {
                worker: "eu-hetzner-1".to_owned(),
                wait: DurationSummaryView {
                    count: 14,
                    median_millis: 18_400,
                },
            },
        ],
        attempts_per_run: vec![
            AttemptCountView {
                attempts: 1,
                runs: 37,
            },
            AttemptCountView {
                attempts: 2,
                runs: 4,
            },
            AttemptCountView {
                attempts: 3,
                runs: 1,
            },
        ],
        utilization: vec![
            WorkerUtilizationView {
                worker: "local-worker".to_owned(),
                slots: 4,
                occupied_millis: 18_400_000,
                share: 0.31,
            },
            WorkerUtilizationView {
                worker: "eu-hetzner-1".to_owned(),
                slots: 6,
                occupied_millis: 11_200_000,
                share: 0.19,
            },
        ],
        needs_attention: NeedsAttentionView {
            approvals: 3,
            failures: 4,
            periods: vec![
                NeedsAttentionPeriodView {
                    start: "2026-12-08".to_owned(),
                    approvals: 1,
                    failures: 1,
                },
                NeedsAttentionPeriodView {
                    start: "2026-12-09".to_owned(),
                    approvals: 1,
                    failures: 1,
                },
                NeedsAttentionPeriodView {
                    start: "2026-12-10".to_owned(),
                    approvals: 1,
                    failures: 2,
                },
            ],
            approval_wait: Some(DurationSummaryView {
                count: 3,
                median_millis: 240_000,
            }),
            retry_wait: Some(DurationSummaryView {
                count: 2,
                median_millis: 180_000,
            }),
            resolution_wait: Some(DurationSummaryView {
                count: 2,
                median_millis: 410_000,
            }),
            failure_wait: Some(DurationSummaryView {
                count: 4,
                median_millis: 320_000,
            }),
        },
        machine_starts: vec![
            MachineStartsView {
                worker: "eu-hetzner-1".to_owned(),
                provider: "hetzner".to_owned(),
                day: "2026-12-08".to_owned(),
                count: 5,
            },
            MachineStartsView {
                worker: "eu-hetzner-1".to_owned(),
                provider: "hetzner".to_owned(),
                day: "2026-12-09".to_owned(),
                count: 6,
            },
            MachineStartsView {
                worker: "eu-hetzner-1".to_owned(),
                provider: "hetzner".to_owned(),
                day: "2026-12-10".to_owned(),
                count: 4,
            },
        ],
    }
}

fn demo_providers() -> ProviderStatusView {
    ProviderStatusView {
        targets: vec![
            ProviderTargetView {
                target: "local".to_owned(),
                label: "Local orchestrator".to_owned(),
                providers: vec![
                    ProviderEntryView {
                        provider: "primary-provider".to_owned(),
                        id: "primary-provider".to_owned(),
                        label: "Primary Provider".to_owned(),
                        accepts: ProviderAccepts {
                            api_key: true,
                            login: Some("device".to_owned()),
                        },
                        mark: Some(demo_brand_mark("#89b4fa")),
                        credential: Some("subscription".to_owned()),
                        expires_at: Some("2027-01-10T18:00:00Z".to_owned()),
                        last_refresh: Some("2026-12-10T17:15:00Z".to_owned()),
                        refreshable: Some(true),
                        error: None,
                    },
                    ProviderEntryView {
                        provider: "cloud-provider".to_owned(),
                        id: "cloud-provider".to_owned(),
                        label: "Cloud Provider".to_owned(),
                        accepts: ProviderAccepts {
                            api_key: true,
                            login: Some("device".to_owned()),
                        },
                        mark: Some(demo_brand_mark("#a6e3a1")),
                        credential: None,
                        expires_at: None,
                        last_refresh: None,
                        refreshable: None,
                        error: None,
                    },
                ],
                error: None,
            },
            ProviderTargetView {
                target: "worker:eu-hetzner-1".to_owned(),
                label: "Worker eu-hetzner-1 (gateway)".to_owned(),
                providers: vec![ProviderEntryView {
                    provider: "primary-provider".to_owned(),
                    id: "primary-provider".to_owned(),
                    label: "Primary Provider".to_owned(),
                    accepts: ProviderAccepts {
                        api_key: true,
                        login: None,
                    },
                    mark: Some(demo_brand_mark("#89b4fa")),
                    credential: Some("api-key".to_owned()),
                    expires_at: None,
                    last_refresh: None,
                    refreshable: None,
                    error: None,
                }],
                error: None,
            },
        ],
        logins: vec![ProviderLoginView {
            id: "login-demo-1".to_owned(),
            target: "local".to_owned(),
            provider: "cloud-provider".to_owned(),
            state: json!({
                "status": "authorizing",
                "url": "https://auth.example.invalid/device",
                "code": "RUNE-4920"
            }),
        }],
    }
}

fn seed_full_mode_base(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.session_loaded = true;
    state.session_permissions = vec![PermissionGrant {
        permission: "admin".to_owned(),
        scope: PermissionScope::Instance,
    }];
    state.session_operations = None;
    if let Some(FactoryOverview::Ready { web_pages, .. }) = state.overview.as_mut() {
        *web_pages = "all".to_owned();
    }
    state.capabilities = demo_capabilities();
    state.configuration = Some(demo_configuration());
    state.agents = vec![
        "coding-agent".to_owned(),
        "reviewer-agent".to_owned(),
        "triage-agent".to_owned(),
    ];
    state.members_ui.members = demo_members();
    state.members_ui.github_identity = Some(GitHubIdentityView::App {
        login: "usine-bot[bot]".to_owned(),
        app: "usine-bot".to_owned(),
    });
    state.workers_ui.data = Some(demo_workers());
    state.providers = Some(demo_providers());
}

fn load_editor_entity(
    state: &mut AppState,
    kind: &str,
    identifier: &str,
    value: Value,
    text: String,
    number: u64,
    editing: bool,
) {
    state.entity_editor.reset();
    state.entity_editor.kind = kind.to_owned();
    state.entity_editor.identifier = identifier.to_owned();
    state.entity_editor.editing = editing;
    state.entity_editor.form_value = value.clone();
    state.entity_editor.source_input = TextEdit::new(text.clone());
    state.entity_editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new(kind, identifier),
        value,
        text,
        number,
        quarantine: None,
        can: None,
    });
}

/// 1. Full-mode Overview with populated Task Statistics, charts, model outcomes, and Run Details open.
pub(crate) fn scene_overview_stats(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Overview;
    state.statistics.window = StatisticsWindow::Days30;
    state
        .statistics
        .data_by_window
        .insert(StatisticsWindow::Days30, demo_statistics_view());
    state.statistics.details_open = true;
    state.statistics.breakdown_tab = StatisticsBreakdownTab::Loop;
    state
        .statistics
        .runs_data_by_window
        .insert(StatisticsWindow::Days30, demo_run_statistics_view());
}

/// 2. Project Settings with loaded `project` entity, lanes, repositories, and GitHub labels.
pub(crate) fn scene_project_settings(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::ProjectSettings {
        project: "core".to_owned(),
    };
    let project_val = json!({
        "id": "core",
        "name": "Core",
        "repositories": ["acme/core", "acme/cli"],
        "lanes": [
            { "name": "Ready", "sources": [{ "label": "ready" }] },
            { "name": "Working", "sources": [{ "label": "working" }] },
            { "name": "Reviewing", "sources": [{ "label": "review" }] },
            { "name": "Closed", "sources": [{ "state": "issue-closed" }] }
        ],
        "release_branches": ["main", "release/*"]
    });
    let project_yaml = "\
id: core
name: Core
repositories:
  - acme/core
  - acme/cli
lanes:
  - name: Ready
    sources:
      - label: ready
  - name: Working
    sources:
      - label: working
  - name: Reviewing
    sources:
      - label: review
  - name: Closed
    sources:
      - state: issue-closed
release_branches:
  - main
  - release/*
"
    .to_owned();
    load_editor_entity(state, "project", "core", project_val, project_yaml, 18, true);
    state.config_catalog.available_repos = vec![
        "acme/core".to_owned(),
        "acme/cli".to_owned(),
        "acme/sandbox-tools".to_owned(),
        "acme/docs".to_owned(),
    ];
    state.config_catalog.repo_labels.insert(
        "acme/core".to_owned(),
        vec![
            RepositoryLabelView {
                name: "ready".to_owned(),
                color: "a6e3a1".to_owned(),
                description: Some("Queued for automated implementation".to_owned()),
            },
            RepositoryLabelView {
                name: "working".to_owned(),
                color: "89b4fa".to_owned(),
                description: Some("Active agent run in progress".to_owned()),
            },
            RepositoryLabelView {
                name: "review".to_owned(),
                color: "cba6f7".to_owned(),
                description: Some("Ready for automated code review".to_owned()),
            },
            RepositoryLabelView {
                name: "changes-requested".to_owned(),
                color: "fab387".to_owned(),
                description: Some("Follow-up edits requested on pull request".to_owned()),
            },
        ],
    );
}

/// 3. Agents roster with dynamic harnesses, 3 valid agents, and 1 invalid agent diagnostic.
pub(crate) fn scene_agents(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Agents;
}

/// 4. Agent detail with loaded Markdown persona, referencing loops, and per-agent model outcomes.
pub(crate) fn scene_agent_detail(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::AgentDetail {
        agent: "coding-agent".to_owned(),
    };
    let persona = "\
# Coding Agent

You own end-to-end feature implementation across `acme/core` and `acme/cli`.

## Working Principles
- Keep domain invariants enforced at construction boundaries.
- Add focused regression tests for every state transition and edge case.
- Run workspace lints and targeted unit suites before opening a pull request.
";
    let agent_val = json!({
        "name": "coding-agent",
        "harness": "primary-harness",
        "model": "primary-model-v2",
        "effort": "high",
        "persona": persona,
    });
    let agent_md = format!(
        "---\nharness: primary-harness\nmodel: primary-model-v2\neffort: high\n---\n\n{persona}"
    );
    load_editor_entity(
        state,
        "agent",
        "coding-agent",
        agent_val,
        agent_md,
        18,
        false,
    );
    state.statistics.agent_window = StatisticsWindow::Days30;
    state
        .statistics
        .data_by_window
        .insert(StatisticsWindow::Days30, demo_statistics_view());
}

/// 5. Workers list showing Local, SSH/Hetzner, Cloudflare workers, live slots, preflight statuses, and 1 removed worker.
pub(crate) fn scene_workers(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Workers;
}

/// 6. Worker detail showing live machines, provisioning backoff alert, preflight checks, and findings.
pub(crate) fn scene_worker_detail(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::WorkerDetail {
        worker: "eu-hetzner-1".to_owned(),
    };
    let worker_val = json!({
        "name": "eu-hetzner-1",
        "kind": "ssh",
        "max_concurrent_attempts": 6,
        "destination": "usine@worker-eu-1.internal",
        "port": 22,
        "identity_file": "~/.ssh/usine_ed25519",
        "root": "/var/lib/usine",
        "gateway": {
            "domain": "gw.usine.internal",
            "destination": "gateway@gw.usine.internal",
            "admin_port": 8443,
            "admin_token_env": "USINE_GATEWAY_TOKEN",
            "llm_providers": ["primary-provider"]
        },
        "container": {
            "image": "ghcr.io/acme/usine-runner:2026.12",
            "cpus": 4.0,
            "memory_mib": 8192,
            "pids": 1024,
            "shm_size_mib": 512,
            "tmpfs_size_mib": 1024
        },
        "provisioner": {
            "provider": "hetzner",
            "server_type": "cpx41",
            "location": "fsn1",
            "image": "ubuntu-24.04",
            "token_env": "HCLOUD_TOKEN"
        }
    });
    let worker_yaml = "\
name: eu-hetzner-1
kind: ssh
max_concurrent_attempts: 6
destination: usine@worker-eu-1.internal
port: 22
root: /var/lib/usine
"
    .to_owned();
    load_editor_entity(
        state,
        "worker",
        "eu-hetzner-1",
        worker_val,
        worker_yaml,
        18,
        false,
    );
}

/// 7. Instance Settings with loaded `usine.yaml`, runtime status, unassigned repo, providers, and server upgrade available.
pub(crate) fn scene_instance_settings(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::InstanceSettings;
    let settings_val = json!({
        "version": 2,
        "settings": {
            "ci_poll_interval": 45,
            "max_children": 8,
            "max_attempt_minutes": 45,
            "max_attempt_tokens": 400000,
            "max_background_wait_minutes": 15,
            "output_retention_days": 30,
            "allow_usage_credits": false,
            "web_pages": "all",
            "upgrade_channel": "latest",
            "upgrade_mode": "propose",
            "supervisor": {
                "harness": "primary-harness",
                "model": "primary-model-v2",
                "effort": "medium"
            }
        },
        "operator": "operator",
        "tracing": {
            "otlp_url": "http://127.0.0.1:4318/v1/traces",
            "service_name": "usine-orchestrator"
        }
    });
    let settings_yaml = "\
version: 2
settings:
  ci_poll_interval: 45
  max_children: 8
  max_attempt_minutes: 45
  max_attempt_tokens: 400000
  output_retention_days: 30
  web_pages: all
  upgrade_channel: latest
  upgrade_mode: propose
  supervisor:
    harness: primary-harness
    model: primary-model-v2
    effort: medium
operator: operator
tracing:
  otlp_url: http://127.0.0.1:4318/v1/traces
  service_name: usine-orchestrator
"
    .to_owned();
    load_editor_entity(
        state,
        "settings",
        "instance",
        settings_val,
        settings_yaml,
        18,
        true,
    );
    state.upgrade_ui.data = Some(UpgradeView {
        running: "0.9.0".to_owned(),
        channel: "latest".to_owned(),
        mode: "propose".to_owned(),
        supported: true,
        available: Some("0.10.0".to_owned()),
        phase: "idle".to_owned(),
        target: None,
        message: None,
        outcome: Some(UpgradeOutcomeView::Good {
            previous: "0.8.4".to_owned(),
            target: "0.9.0".to_owned(),
        }),
    });
}

/// 8. Instance Access showing role bindings and allowed supervisor calls.
pub(crate) fn scene_access(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::InstanceAccess;
    state.access_ui.actions = vec![
        PermissionRequestView {
            id: "req-901".to_owned(),
            conversation: "conv-1".to_owned(),
            turn: "turn-4".to_owned(),
            tool_call: Some("call-1".to_owned()),
            operation: "operator.retry".to_owned(),
            summary: "Retry failed run run-135 on acme/core".to_owned(),
            arguments: json!({ "runId": "run-135" }),
            target: "acme/core#135".to_owned(),
            project: Some("core".to_owned()),
            permission: "operate".to_owned(),
            grantable: true,
            requested_at: "2026-12-10T16:40:00Z".to_owned(),
            state: json!({
                "_tag": "Ran",
                "allowance": {
                    "_tag": "AllowedOnce",
                    "by": { "id": 1001, "login": "operator" },
                    "at": "2026-12-10T16:40:30Z"
                },
                "endedAt": "2026-12-10T16:40:32Z",
                "result": "Queued retry attempt #2"
            }),
            reported_in: Some("turn-4".to_owned()),
            answerable: false,
        },
        PermissionRequestView {
            id: "req-902".to_owned(),
            conversation: "conv-2".to_owned(),
            turn: "turn-7".to_owned(),
            tool_call: Some("call-3".to_owned()),
            operation: "operator.approve".to_owned(),
            summary: "Approve pull request opening on acme/core#142".to_owned(),
            arguments: json!({ "runId": "run-142" }),
            target: "acme/core#142".to_owned(),
            project: Some("core".to_owned()),
            permission: "operate".to_owned(),
            grantable: true,
            requested_at: "2026-12-10T17:12:00Z".to_owned(),
            state: json!({
                "_tag": "Ran",
                "allowance": {
                    "_tag": "CoveredByGrant",
                    "by": { "id": 1002, "login": "grace" },
                    "at": "2026-12-10T17:12:01Z",
                    "grant": "grant-core-approve"
                },
                "endedAt": "2026-12-10T17:12:03Z",
                "result": "Approved run-142"
            }),
            reported_in: Some("turn-7".to_owned()),
            answerable: false,
        },
    ];
}

/// 9. Project Access showing project role bindings and active/revoked standing supervisor grants.
pub(crate) fn scene_project_access(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::ProjectAccess {
        project: "core".to_owned(),
    };
    state.access_ui.grants = vec![
        StandingGrantView {
            id: "grant-core-approve".to_owned(),
            operation: "operator.approve".to_owned(),
            summary: "Approve queued runs in Core".to_owned(),
            project: "core".to_owned(),
            member: RequestActorView {
                id: "1002".to_owned(),
                login: "grace".to_owned(),
            },
            request: "req-880".to_owned(),
            created_at: "2026-12-07T09:30:00Z".to_owned(),
            last_used_at: Some("2026-12-10T17:12:01Z".to_owned()),
            revoked: None,
            applies: true,
            revocable: true,
        },
        StandingGrantView {
            id: "grant-core-retry".to_owned(),
            operation: "operator.retry".to_owned(),
            summary: "Retry failed runs on flaky integration tests".to_owned(),
            project: "core".to_owned(),
            member: RequestActorView {
                id: "1003".to_owned(),
                login: "sam".to_owned(),
            },
            request: "req-865".to_owned(),
            created_at: "2026-12-03T14:20:00Z".to_owned(),
            last_used_at: Some("2026-12-08T11:05:00Z".to_owned()),
            revoked: Some(GrantRevocationView {
                by: "operator".to_owned(),
                at: "2026-12-09T18:00:00Z".to_owned(),
            }),
            applies: false,
            revocable: false,
        },
    ];
}

/// 10. Instance Configuration History showing day-grouped revisions and 1 expanded revision with unified diff.
pub(crate) fn scene_history(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::InstanceHistory;
    state.history_ui.revisions = vec![
        ConfigurationRevisionSummary {
            number: 18,
            actor: Some("operator".to_owned()),
            time: "2026-12-10T17:10:00Z".to_owned(),
            message: Some("Raise coding-agent effort to high for Core refactors".to_owned()),
            entities: vec![ConfigurationEntityKey::new("agent", "coding-agent")],
        },
        ConfigurationRevisionSummary {
            number: 17,
            actor: Some("grace".to_owned()),
            time: "2026-12-10T13:25:00Z".to_owned(),
            message: Some("Add acme/cli repository to Core project".to_owned()),
            entities: vec![ConfigurationEntityKey::new("project", "core")],
        },
        ConfigurationRevisionSummary {
            number: 16,
            actor: Some("operator".to_owned()),
            time: "2026-12-09T19:40:00Z".to_owned(),
            message: Some("Enable OTLP tracing export on instance settings".to_owned()),
            entities: vec![ConfigurationEntityKey::new("settings", "instance")],
        },
        ConfigurationRevisionSummary {
            number: 15,
            actor: Some("operator".to_owned()),
            time: "2026-12-06T11:05:00Z".to_owned(),
            message: Some("Provision eu-hetzner-1 SSH worker".to_owned()),
            entities: vec![ConfigurationEntityKey::new("worker", "eu-hetzner-1")],
        },
    ];
    state.history_ui.expanded.insert(18);
    state.history_ui.details.insert(
        18,
        ConfigurationRevisionView {
            number: 18,
            actor: Some("operator".to_owned()),
            time: "2026-12-10T17:10:00Z".to_owned(),
            message: Some("Raise coding-agent effort to high for Core refactors".to_owned()),
            entities: vec![ConfigurationEntityKey::new("agent", "coding-agent")],
            changes: vec![ConfigurationRevisionChange {
                key: ConfigurationEntityKey::new("agent", "coding-agent"),
                before: Some(json!({
                    "name": "coding-agent",
                    "harness": "primary-harness",
                    "model": "primary-model-v2",
                    "effort": "medium",
                    "persona": "Implement changes cleanly and keep diffs focused."
                })),
                after: Some(json!({
                    "name": "coding-agent",
                    "harness": "primary-harness",
                    "model": "primary-model-v2",
                    "effort": "high",
                    "persona": "Implement changes cleanly, verify every invariant, and keep diffs focused."
                })),
                position: None,
                before_text: None,
                after_text: None,
            }],
            can: None,
        },
    );
}

/// 11. Instance Members showing GitHub App identity, 3 members, and clickable role-binding pills.
pub(crate) fn scene_members(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Members;
}

/// 12. API Tokens showing one-time created secret banner, scope matrix, active device token, and browser session.
pub(crate) fn scene_tokens(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Tokens;
    state.tokens_ui.created_secret =
        Some("usine_pat_demo_9f2c8b41e7a03d65f1b2c4e8a9017d33".to_owned());
    state.tokens_ui.create_scopes = vec![PermissionGrant {
        permission: "operate".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    state.tokens_ui.tokens = vec![
        InstanceTokenView {
            id: "tok-ci-runner".to_owned(),
            name: "CI release helper".to_owned(),
            created_at: 1_795_000_000_000,
            last_used_at: Some(1_796_922_000_000),
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "operate".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            }],
            operations: Some(vec![
                "operator.approve".to_owned(),
                "operator.retry".to_owned(),
            ]),
            plugin_operations: vec!["source.poll".to_owned()],
            unknown_operations: None,
            expires_at: Some(1_802_000_000_000),
        },
        InstanceTokenView {
            id: "sess-desktop-1".to_owned(),
            name: "Browser session (macOS)".to_owned(),
            created_at: 1_796_400_000_000,
            last_used_at: Some(1_796_925_000_000),
            kind: "session".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "admin".to_owned(),
                scope: PermissionScope::Instance,
            }],
            operations: None,
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        },
    ];
    state.plugin_operations = vec![
        PluginOperationView {
            name: "source.poll".to_owned(),
            plugin: "source-sync".to_owned(),
            label: "Check again now".to_owned(),
            permission: "operate".to_owned(),
            scope: "repository".to_owned(),
            confirm: false,
            parameters: serde_json::Map::new(),
        },
        PluginOperationView {
            name: "tracker.sync".to_owned(),
            plugin: "issue-tracker".to_owned(),
            label: "Resync tracker".to_owned(),
            permission: "maintain".to_owned(),
            scope: "instance".to_owned(),
            confirm: true,
            parameters: serde_json::Map::new(),
        },
    ];
}

/// 13. Instance Plugins showing trust callout, bundled + external + failed plugins, capabilities, secrets status, and preflight findings.
pub(crate) fn scene_plugins(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Plugins;
    state.plugins = Some(PluginsView {
        trust: Message {
            code: "plugins.trust".to_owned(),
            data: json!({}),
            message: "Plugins run inside the server process with the instance's credentials and permissions. Only load packages you trust.".to_owned(),
        },
        agent_operations: Message {
            code: "plugins.agent_operations".to_owned(),
            data: json!({}),
            message: "Agents can call a plugin operation only when their token explicitly lists it and holds the operation's permission.".to_owned(),
        },
        plugins: vec![
            PluginView {
                name: "source-sync".to_owned(),
                bundled: true,
                package: "@usine/plugin-source".to_owned(),
                version: Some("0.14.0".to_owned()),
                level: Some("0.4".to_owned()),
                adapter: None,
                load: "Loaded".to_owned(),
                reason: None,
                running: true,
                preflight: Some(PluginPreflightView {
                    plugin: "source-sync".to_owned(),
                    outcome: "Passed".to_owned(),
                    findings: Vec::new(),
                    at: "2026-12-10T17:50:00Z".to_owned(),
                }),
                manifest: Some(PluginManifestView {
                    settings: json!({
                        "type": "object",
                        "properties": {
                            "poll_interval": {
                                "type": "integer",
                                "description": "Seconds between repository polling passes."
                            }
                        }
                    }),
                    secrets: vec![PluginSecretView {
                        id: "webhook_secret".to_owned(),
                        description: "HMAC secret used to verify incoming webhook deliveries.".to_owned(),
                        required: false,
                        variable: Some("USINE_SOURCE_WEBHOOK_SECRET".to_owned()),
                        set: true,
                    }],
                    egress: vec!["api.example.test".to_owned()],
                    streams: vec![
                        PluginStreamView {
                            name: "source.issue".to_owned(),
                            label: "Issues".to_owned(),
                            settings: json!({}),
                        },
                        PluginStreamView {
                            name: "source.pr".to_owned(),
                            label: "Pull requests".to_owned(),
                            settings: json!({}),
                        },
                    ],
                    webhook: true,
                    uses: Vec::new(),
                    factory_events: Vec::new(),
                    operations: vec![PluginOperationView {
                        name: "source.poll".to_owned(),
                        plugin: "source-sync".to_owned(),
                        label: "Check again now".to_owned(),
                        permission: "operate".to_owned(),
                        scope: "repository".to_owned(),
                        confirm: false,
                        parameters: serde_json::Map::new(),
                    }],
                }),
                can: PluginCan {
                    run_preflight: Can::allowed(),
                },
            },
            PluginView {
                name: "issue-tracker".to_owned(),
                bundled: false,
                package: "@acme/usine-tracker".to_owned(),
                version: Some("1.2.3".to_owned()),
                level: Some("0.4".to_owned()),
                adapter: Some("0.3".to_owned()),
                load: "Loaded".to_owned(),
                reason: None,
                running: true,
                preflight: Some(PluginPreflightView {
                    plugin: "issue-tracker".to_owned(),
                    outcome: "Degraded".to_owned(),
                    findings: vec![PluginPreflightFindingView {
                        code: "tracker.webhook_secret_unset".to_owned(),
                        title: "Webhook secret is not set".to_owned(),
                        message: r"Set `TRACKER\_WEBHOOK\_SECRET` to verify incoming webhook deliveries.".to_owned(),
                    }],
                    at: "2026-12-10T17:44:00Z".to_owned(),
                }),
                manifest: Some(PluginManifestView {
                    settings: json!({}),
                    secrets: vec![
                        PluginSecretView {
                            id: "api_token".to_owned(),
                            description: "API token for reading tracker issues.".to_owned(),
                            required: true,
                            variable: Some("TRACKER_API_TOKEN".to_owned()),
                            set: true,
                        },
                        PluginSecretView {
                            id: "webhook_secret".to_owned(),
                            description: "Signing secret for webhook deliveries.".to_owned(),
                            required: true,
                            variable: Some("TRACKER_WEBHOOK_SECRET".to_owned()),
                            set: false,
                        },
                    ],
                    egress: vec!["*.tracker.example".to_owned()],
                    streams: vec![PluginStreamView {
                        name: "tracker.ticket".to_owned(),
                        label: "Tickets".to_owned(),
                        settings: json!({}),
                    }],
                    webhook: true,
                    uses: vec![PluginUseView {
                        service: "storage".to_owned(),
                        sentence: Message {
                            code: "uses.storage".to_owned(),
                            data: json!({}),
                            message: "Reads and writes plugin-scoped state in the instance store.".to_owned(),
                        },
                    }],
                    factory_events: vec![PluginFactoryEventView {
                        event: "run.completed".to_owned(),
                        sentence: Message {
                            code: "event.run_completed".to_owned(),
                            data: json!({}),
                            message: "Receives completed run notifications.".to_owned(),
                        },
                    }],
                    operations: vec![PluginOperationView {
                        name: "tracker.sync".to_owned(),
                        plugin: "issue-tracker".to_owned(),
                        label: "Resync tracker".to_owned(),
                        permission: "maintain".to_owned(),
                        scope: "instance".to_owned(),
                        confirm: true,
                        parameters: serde_json::Map::new(),
                    }],
                }),
                can: PluginCan {
                    run_preflight: Can::allowed(),
                },
            },
            PluginView {
                name: "legacy-alerts".to_owned(),
                bundled: false,
                package: "@acme/usine-legacy-alerts".to_owned(),
                version: Some("0.1.0".to_owned()),
                level: None,
                adapter: None,
                load: "Failed".to_owned(),
                reason: Some("Plugin contract level 0.1 is older than the minimum supported level 0.3.".to_owned()),
                running: false,
                preflight: None,
                manifest: None,
                can: PluginCan {
                    run_preflight: Can::refused(Message {
                        code: "plugin.not_loaded".to_owned(),
                        data: json!({}),
                        message: "Preflight requires a loaded plugin.".to_owned(),
                    }),
                },
            },
        ],
    });
}
