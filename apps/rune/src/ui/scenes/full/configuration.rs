use serde_json::json;
use usine_rune_core::api::types::{
    AgentConfigSummary, BrainOptionView, BrandMark, ConfigFileError, ConfigLaneSourceView,
    ConfigLaneView, ConfigProblem, ConfigProjectView, ConfigurationCapabilitiesView,
    ConfigurationView, ContainerLimitsView, ContainerView, DeclaredLabelView, GatewayView,
    HarnessPreflightView, HarnessPresentationView, InstanceSettingsView, InvalidAgentView,
    LabelStateView, LoopFileView, MachineView, MarkDarkVariant, MarkDrawing, MarkFill, MarkPath,
    MemberView, PermissionScope, PreflightCheckView, ProvisioningPauseView, RemovedWorkerView,
    RepositoryConfigView, RepositoryLaneConfigView, RepositoryLaneSourceView, ResumeCommandView,
    RoleBindingView, SupervisorRuleView, SupervisorSettingsView, TracingSettingsView,
    WorkerConfigurationView, WorkerSlots, WorkersResponse,
};

fn demo_star(color: &str) -> MarkDrawing {
    MarkDrawing {
        view_box: [0.0, 0.0, 16.0, 16.0],
        paths: vec![MarkPath {
            d: "M8 1 L9.6 5.6 L14.5 4.5 L11.2 8 L14.5 11.5 L9.6 10.4 L8 15 L6.4 10.4 L1.5 11.5 L4.8 8 L1.5 4.5 L6.4 5.6 Z"
                .to_owned(),
            fill: MarkFill::Color(color.to_owned()),
            opacity: 1.0,
            fill_rule: "nonzero".to_owned(),
        }],
    }
}

/// A logo with one color for every theme, as the server has.
pub(in crate::ui::scenes) fn demo_color_mark() -> BrandMark {
    BrandMark {
        light: demo_star("#d97757"),
        dark: MarkDarkVariant::Mode("light".to_owned()),
    }
}

/// A black logo with a white one for dark themes, as the server has.
pub(super) fn demo_plain_mark() -> BrandMark {
    BrandMark {
        light: demo_star("#111111"),
        dark: MarkDarkVariant::Drawing(demo_star("#f6f6f6")),
    }
}

pub(super) fn demo_capabilities() -> ConfigurationCapabilitiesView {
    ConfigurationCapabilitiesView {
        harnesses: vec!["primary-harness".to_owned(), "fast-harness".to_owned()],
        harness_details: vec![
            HarnessPresentationView {
                id: "primary-harness".to_owned(),
                label: "Primary Harness".to_owned(),
                mark: Some(demo_color_mark()),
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
                mark: Some(demo_plain_mark()),
                handoff: Some(ResumeCommandView {
                    command: "fast-agent --attach {session}".to_owned(),
                    home_variable: None,
                    gateway: true,
                }),
                own_tools: Some("all".to_owned()),
            },
        ],
        supervisor_harnesses: vec!["primary-harness".to_owned(), "fast-harness".to_owned()],
        pools: Vec::new(),
        streams: Vec::new(),
        form_kinds: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    }
}

pub(super) fn demo_workers() -> WorkersResponse {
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
                image_digest: None,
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
                image_digest: Some(
                    "sha256:7c1f0a94e2d85b36c9e47d10f8a2b5637e0d9c418fb62a35d7e8014c96ab3f52"
                        .to_owned(),
                ),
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
                image_digest: None,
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

pub(super) fn demo_members() -> Vec<MemberView> {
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

pub(super) fn demo_configuration() -> ConfigurationView {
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
            extra: Default::default(),
                    name: "ready".to_owned(),
                    color: Some("a6e3a1".to_owned()),
                    description: Some("Queued for automated implementation".to_owned()),
                },
                DeclaredLabelView {
            extra: Default::default(),
                    name: "working".to_owned(),
                    color: Some("89b4fa".to_owned()),
                    description: Some("Active agent run in progress".to_owned()),
                },
                DeclaredLabelView {
            extra: Default::default(),
                    name: "review".to_owned(),
                    color: Some("cba6f7".to_owned()),
                    description: Some("Ready for automated code review".to_owned()),
                },
                DeclaredLabelView {
            extra: Default::default(),
                    name: "changes-requested".to_owned(),
                    color: Some("fab387".to_owned()),
                    description: Some("Follow-up edits requested on pull request".to_owned()),
                },
            ],
            release_branches: vec!["main".to_owned(), "release/*".to_owned()],
        }],
        rules: supervisor_rules(),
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
                workers: None,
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
                workers: None,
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
                workers: None,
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
                options: vec![BrainOptionView::effort("high", "High")],
                persona: "Implement changes cleanly, verify every invariant, and keep diffs focused."
                    .to_owned(),
                loops: vec!["core/implement".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
            },
            AgentConfigSummary {
                name: "reviewer-agent".to_owned(),
                file: "agents/reviewer-agent.md".to_owned(),
                harness: "primary-harness".to_owned(),
                model: "primary-model-v2".to_owned(),
                options: vec![BrainOptionView::effort("medium", "Medium")],
                persona: "Review pull requests for concurrency bugs, regressions, and API drift."
                    .to_owned(),
                loops: vec!["core/review".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
            },
            AgentConfigSummary {
                name: "triage-agent".to_owned(),
                file: "agents/triage-agent.md".to_owned(),
                harness: "fast-harness".to_owned(),
                model: "fast-model-v1".to_owned(),
                options: Vec::new(),
                persona: "Summarize incoming issues, detect duplicates, and attach severity labels."
                    .to_owned(),
                loops: vec!["core/triage".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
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
                message: "Unknown harness 'retired-harness' in frontmatter; expected one of primary-harness, fast-harness."
                    .to_owned(),
                details: vec![ConfigProblem {
                    path: vec![json!("harness")],
                    message: "Expected a supported harness".to_owned(),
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
            max_reattach_minutes: Some(60),
            allow_usage_credits: false,
            repository_trust: "members".to_owned(),
            output_retention_days: Some(30),
            web_pages: "all".to_owned(),
            supervisor_placement: Some("local".to_owned()),
            supervisor: Some(SupervisorSettingsView {
                harness: "primary-harness".to_owned(),
                model: "primary-model-v2".to_owned(),
                options: vec![BrainOptionView::effort("medium", "Medium")],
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

/// An active rule, and a paused one that isn't loaded because its plugin isn't.
fn supervisor_rules() -> Vec<SupervisorRuleView> {
    vec![
        SupervisorRuleView {
            name: "review-failures".to_owned(),
            scope: PermissionScope::Instance,
            stream: "usine.need".to_owned(),
            paused: false,
            active: true,
            quarantine: None,
        },
        SupervisorRuleView {
            name: "answer-pings".to_owned(),
            scope: PermissionScope::Instance,
            stream: "echo.ping".to_owned(),
            paused: true,
            active: false,
            quarantine: Some(ConfigFileError {
                file: "rule:answer-pings".to_owned(),
                stage: "plugin".to_owned(),
                message: "The plugin of echo.ping isn't loaded.".to_owned(),
                ..Default::default()
            }),
        },
    ]
}
