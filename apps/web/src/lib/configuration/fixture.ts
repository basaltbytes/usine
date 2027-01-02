import { Harness } from "@usine/core/agent/brain";
import { ConfigurationCapabilitiesView, ConfigurationView } from "@usine/api/configuration";
import { capabilitiesJson } from "./capabilities-json";
import { Schema } from "effect";

const label = (
  name: string,
  overrides: Partial<{
    readonly onGitHub: boolean | null;
    readonly color: string | null;
    readonly declared: boolean;
    readonly failure: string | null;
  }> = {},
) => ({
  name,
  onGitHub: overrides.onGitHub === undefined ? true : overrides.onGitHub,
  color: overrides.color === undefined ? "0e8a16" : overrides.color,
  description: null,
  declared: overrides.declared ?? true,
  failure:
    overrides.failure === undefined || overrides.failure === null
      ? null
      : {
          repository: "basaltbytes/usine",
          label: name,
          errorTag: "GitHubApiError",
          message: overrides.failure,
        },
});

const fileError = (file: string, stage: string, message: string) => ({
  _tag: "ConfigFileError",
  file,
  stage,
  message,
});

const startDevPrompt = `Implement issue #{{ item.number }}, **{{ item.title }}**, in {{ repo.name }}.

1. Read the issue and its comments.
2. Make the change with tests, then run \`pnpm test\`.
3. Open a pull request that closes #{{ item.number }}.
`;

/** Returns the ISO instant `minutes` before the fixture loads, or after it for a negative count. */
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const deferredHarness = (harness: string, checkedAt: string) => ({
  harness,
  check: {
    _tag: "Deferred",
    checkedAt,
    message: "Checked on the first machine, then every 86400 seconds when a machine is created.",
  },
});

/** A worker without a provisioner, as every kind but a provisioned SSH Worker has. */
const unprovisioned = {
  preflightRunning: false,
  findings: [],
  provisioner: null,
  machines: [],
  provisioning: null,
};

/** The `can` entry of an idle Worker of a running scheduler. */
const idle = { runPreflight: { allowed: true } };

/** Returns the `can` entry that the server gives a Worker with `running` Attempts. */
const attemptsRunning = (worker: string, running: number) => ({
  runPreflight: {
    allowed: false,
    reason: {
      code: "usine.worker_attempts_running",
      data: { worker, running },
      message: `Attempts still run on worker ${worker}. Run preflight after they end.`,
    },
  },
});

/** The `pause` and `unpause` entries that the server sends for a loop that is `paused` or not. */
const loopCan = (loop: string, paused: boolean) => {
  const refusal = (code: string, message: string) => ({
    allowed: false,
    reason: { code, data: { loop }, message },
  });
  return paused
    ? {
        pause: refusal("usine.loop_paused", `Loop ${loop} is already paused.`),
        unpause: { allowed: true },
      }
    : {
        pause: { allowed: true },
        unpause: refusal("usine.loop_not_paused", `Loop ${loop} isn't paused.`),
      };
};

/**
 * The configuration view JSON, with loaded and quarantined Loops, a roster with an invalid Agent, a
 * local Worker, two SSH Workers with a destination, a Hetzner Worker with machines in flight and a
 * failed creation, a Boat Worker, and two repositories. Machine times are relative to the load.
 */
export const configurationJson = {
  loops: [
    {
      name: "start-dev",
      file: "loops/start-dev.md",
      stream: "github.issue",
      condition:
        'item.labels.nodes.exists(label, label.name == "ready") && item.assignees.totalCount == 0',
      label: [],
      without: [],
      settings: {},
      backfill: null,
      selector: null,
      repositories: ["basaltbytes/usine", "basaltbytes/site"],
      approval: "required",
      maxCycles: 3,
      permissions: "write",
      priority: null,
      check: null,
      step: "implement",
      agent: "developer",
      prompt: startDevPrompt,
      paused: false,
      undeclaredLabels: ["urgent"],
      labels: {
        onStart: { add: ["agent-in-progress"], remove: ["ready-for-agent"] },
        onQuestion: { add: ["ready-for-agent"], remove: [] },
        onBlocked: null,
        outcomes: [],
      },
      undeclaredLabelChanges: ["agent-in-progress"],
      can: loopCan("start-dev", false),
    },
    {
      name: "review-pr",
      file: "loops/review-pr.md",
      stream: "github.pr",
      condition: "!item.isDraft",
      label: ["ready-for-review"],
      without: ["ready-to-merge"],
      settings: {},
      backfill: null,
      selector: { repos: null, tags: ["engine"] },
      repositories: ["basaltbytes/usine"],
      approval: "none",
      maxCycles: 2,
      permissions: "read",
      priority: 2,
      check: null,
      step: "review",
      agent: "reviewer",
      prompt: "Review the pull request.",
      paused: true,
      undeclaredLabels: [],
      labels: {
        onStart: { add: [], remove: ["ready-for-review"] },
        onQuestion: null,
        onBlocked: null,
        outcomes: [
          {
            name: "passed",
            when: "You posted the review and it has no blocking finding.",
            add: ["ready-to-merge", "review-pased"],
            remove: ["agent-review-findings"],
          },
          {
            name: "findings",
            when: "You posted a review with at least one blocking finding.",
            add: ["agent-review-findings"],
            remove: [],
          },
        ],
      },
      undeclaredLabelChanges: ["review-pased"],
      can: loopCan("review-pr", true),
    },
  ],
  quarantinedLoops: [
    {
      name: "ghost",
      file: "loops/ghost.md",
      error: fileError(
        "loops/ghost.md",
        "reference",
        'Unknown agent "ghost": agents/ghost.md is missing or invalid. Fix the agent file, or set agent to an existing agent.',
      ),
    },
  ],
  agents: [
    {
      name: "developer",
      file: "agents/developer.md",
      harness: Harness.make("codex"),
      model: "gpt-5.6-sol",
      options: [{ id: "effort", label: "Effort", value: "high", valueLabel: "High" }],
      persona: "You implement issues.\n\n- Keep changes small.\n- Run the tests.",
      loops: ["start-dev"],
      modelWarnings: [],
    },
    {
      name: "reviewer",
      file: "agents/reviewer.md",
      harness: Harness.make("claude"),
      model: "claude-opus-4-1",
      options: [{ id: "effort", label: "Effort", value: "xhigh", valueLabel: "Extra high" }],
      persona: "You review pull requests.",
      loops: ["review-pr"],
      modelWarnings: [],
    },
  ],
  invalidAgents: [
    {
      name: "broken",
      file: "agents/broken.md",
      error: fileError(
        "agents/broken.md",
        "yaml",
        "Flow sequence in block collection must be sufficiently indented",
      ),
    },
  ],
  workers: [
    {
      name: "local",
      kind: "local",
      maxConcurrentAttempts: 2,
      destination: null,
      port: null,
      identityFile: null,
      root: null,
      gateway: null,
      container: null,
      containerLimits: null,
      ...unprovisioned,
      slots: { capacity: 2, leased: 1 },
      can: attemptsRunning("local", 1),
      prerequisites: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
      harnesses: [
        {
          harness: Harness.make("claude"),
          check: {
            _tag: "Failed",
            checkedAt: "2026-10-20T09:15:00.000Z",
            capability: "harness-login",
            message: "Claude Code needs a subscription login. Run claude auth login on the worker.",
          },
        },
        {
          harness: Harness.make("codex"),
          check: { _tag: "Passed", checkedAt: "2026-10-20T09:15:00.000Z" },
        },
      ],
    },
    {
      name: "eu-1",
      kind: "ssh",
      maxConcurrentAttempts: 3,
      destination: "usine@eu-1",
      port: null,
      identityFile: "~/.ssh/usine_worker",
      root: "/srv/usine",
      gateway: {
        domain: "gw.internal",
        destination: "usine-gateway",
        adminPort: 7070,
        adminTokenEnv: "USINE_GATEWAY_ADMIN_TOKEN",
        llmProviders: ["anthropic-messages"],
      },
      container: {
        image: null,
        cpus: null,
        memoryMib: 3584,
        pids: null,
        shmSizeMib: null,
        tmpfsSizeMib: null,
      },
      containerLimits: null,
      ...unprovisioned,
      slots: { capacity: 3, leased: 0 },
      can: idle,
      prerequisites: null,
      harnesses: [],
    },
    {
      name: "eu-2",
      kind: "ssh",
      maxConcurrentAttempts: 1,
      destination: "usine@eu-2",
      port: null,
      identityFile: null,
      root: "/srv/usine",
      gateway: null,
      container: {
        image: "registry.example/usine-worker:custom",
        cpus: 1.5,
        memoryMib: 6144,
        pids: 2048,
        shmSizeMib: null,
        tmpfsSizeMib: null,
      },
      containerLimits: null,
      ...unprovisioned,
      slots: { capacity: 1, leased: 0 },
      can: idle,
      prerequisites: {
        _tag: "Degraded",
        checkedAt: "2026-10-20T08:00:00.000Z",
        message:
          "Docker isn't installed, so attempts run as the SSH user and can read each other's credentials. Install Docker to run each attempt in its own container.",
      },
      harnesses: [
        {
          harness: Harness.make("claude"),
          check: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
        },
      ],
    },
    {
      name: "hz-pool",
      preflightRunning: false,
      findings: [],
      kind: "ssh",
      maxConcurrentAttempts: 3,
      destination: null,
      port: null,
      identityFile: "~/.ssh/usine_hetzner",
      root: "/srv/usine",
      gateway: {
        domain: "gw.internal",
        destination: "usine-gateway",
        adminPort: 7070,
        adminTokenEnv: "USINE_GATEWAY_ADMIN_TOKEN",
        llmProviders: ["anthropic-messages"],
      },
      container: {
        image: null,
        cpus: null,
        memoryMib: null,
        pids: null,
        shmSizeMib: null,
        tmpfsSizeMib: null,
      },
      containerLimits: null,
      provisioner: {
        _tag: "hetzner",
        tokenEnv: "HCLOUD_TOKEN",
        serverType: "cx33",
        location: "nbg1",
        image: "usine-worker-2026-10-24",
        network: "usine-private",
        firewall: null,
        sshKey: "usine-orchestrator",
        sshUser: "usine",
        labels: { team: "platform" },
        apiKeys: {},
      },
      machines: [
        {
          worker: "hz-pool",
          provider: "hetzner",
          state: "deleting",
          id: "52341001",
          runId: null,
          attemptId: "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5",
          attempts: 1,
          since: minutesAgo(95),
        },
        {
          worker: "hz-pool",
          provider: "hetzner",
          state: "ready",
          id: "52341896",
          runId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
          attemptId: "3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7",
          attempts: 1,
          since: minutesAgo(12),
        },
        {
          worker: "hz-pool",
          provider: "hetzner",
          state: "creating",
          id: null,
          runId: "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a",
          attemptId: null,
          attempts: 1,
          since: minutesAgo(1),
        },
      ],
      provisioning: {
        reason: "quota",
        message: "Hetzner Cloud refused the server: server limit reached (resource_limit_exceeded)",
        failures: 3,
        failedAt: minutesAgo(2),
        retryAt: minutesAgo(-6),
        blocked: true,
      },
      slots: { capacity: 3, leased: 2 },
      can: attemptsRunning("hz-pool", 2),
      prerequisites: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
      harnesses: [deferredHarness("claude", "2026-10-20T08:00:00.000Z")],
    },
    {
      name: "boat-pool",
      preflightRunning: false,
      findings: [],
      kind: "ssh",
      maxConcurrentAttempts: 2,
      destination: null,
      port: null,
      identityFile: "~/.ssh/usine_boat",
      root: "/home/usine",
      gateway: null,
      container: null,
      containerLimits: null,
      provisioner: {
        _tag: "boat",
        tokenEnv: "BOAT_API_KEY",
        size: "default",
        apiKeys: { anthropic: "ANTHROPIC_API_KEY" },
      },
      machines: [],
      provisioning: null,
      slots: { capacity: 2, leased: 0 },
      can: idle,
      prerequisites: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
      harnesses: [deferredHarness("claude", "2026-10-20T09:30:00.000Z")],
    },
    {
      name: "boxd-pool",
      preflightRunning: false,
      findings: [],
      kind: "ssh",
      maxConcurrentAttempts: 2,
      destination: null,
      port: null,
      identityFile: null,
      root: "/home/boxd/.usine",
      gateway: null,
      container: null,
      containerLimits: null,
      provisioner: {
        _tag: "boxd",
        tokenEnv: "BOXD_API_KEY",
        endpoint: null,
        region: "fra",
        size: "2x8",
        snapshot: "usine-attempt",
        isolated: true,
        managedSignIns: false,
        egress: null,
        apiKeys: { anthropic: "ANTHROPIC_API_KEY" },
      },
      machines: [],
      provisioning: null,
      slots: { capacity: 2, leased: 0 },
      can: idle,
      prerequisites: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
      harnesses: [deferredHarness("claude", "2026-10-20T09:30:00.000Z")],
    },
  ],
  removedWorkers: [{ name: "spare", running: 1 }],
  projects: [
    {
      id: "usine",
      name: "Usine",
      repositories: ["basaltbytes/usine"],
      labels: [{ name: "ready", color: "0e8a16", description: "Ready for work" }],
      lanes: [
        { name: "Ready", sources: [{ label: "ready" }] },
        { name: "Review", sources: [{ label: "review" }] },
      ],
    },
  ],
  repositories: [
    {
      name: "basaltbytes/usine",
      tags: ["engine"],
      lanes: [
        { name: "Ready", sources: [{ _tag: "Label", label: label("ready") }] },
        {
          name: "In review",
          sources: [
            {
              _tag: "Label",
              label: label("ready-for-review", {
                onGitHub: false,
                color: null,
                failure: "GitHub rejected the request with status 403",
              }),
            },
            { _tag: "State", state: "pr-open" },
          ],
        },
      ],
      declaredLabels: [label("ready")],
      loops: ["start-dev", "review-pr"],
    },
    {
      name: "basaltbytes/site",
      tags: [],
      lanes: [],
      declaredLabels: [label("ready", { onGitHub: null })],
      loops: ["start-dev"],
    },
  ],
  settings: {
    ciPollInterval: 60,
    maxChildren: 4,
    maxAttemptMinutes: null,
    maxAttemptTokens: 20_000_000,
    maxBackgroundWaitMinutes: null,
    maxReattachMinutes: null,
    allowUsageCredits: false,
    repositoryTrust: "members",
    outputRetentionDays: null,
    webPages: "all",
    supervisorPlacement: "container",
    supervisor: null,
    operator: "PhilDL",
    lastHintAt: null,
    tracing: { otlpUrl: "http://localhost:4318/v1/traces", serviceName: "usine-eu" },
  },
};

export const configurationFixture = (): ConfigurationView =>
  Schema.decodeUnknownSync(ConfigurationView)(configurationJson);

/** The configuration capabilities of `capabilitiesJson`, as the API client decodes them. */
export const capabilitiesFixture = (): ConfigurationCapabilitiesView =>
  Schema.decodeSync(Schema.toCodecJson(ConfigurationCapabilitiesView))(capabilitiesJson);
