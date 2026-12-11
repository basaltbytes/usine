import type { SupervisorPlacementKind } from "@usine/core/agent";
import { WebPages } from "@usine/core/configuration";
import { chooseLabel } from "~/lib/configuration/strings";
import type { LoopApproval, LoopPermissions } from "@usine/core/loop";
import { UpgradeChannel, UpgradeMode } from "@usine/core/upgrade";
import { CONTAINER_LIMITS, type ContainerLimit, type WorkerKind } from "@usine/core/worker";
import type {
  ContainerView,
  LoopFileView,
  PluginLoadView,
  PluginPreflightView,
  PreflightCheckView,
  WorkerConfigurationView,
} from "@usine/api/configuration";
import type { Permission } from "@usine/core/access";
import type { OperationScope } from "@usine/core/plugin";
import type { StatisticsWindow } from "@usine/api/statistics";
import type { ConfigurationEntityKind } from "@usine/core/configuration";
import type { RevisionStep } from "@usine/api/configuration";
import { windowPhrase } from "~/lib/strings";

export const plural = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

export const workerKindLabel = {
  local: "Local",
  "exe.dev": "exe.dev",
  ssh: "SSH",
  cloudflare: "Cloudflare",
} satisfies Record<WorkerKind, string>;

/** The heading of what a Worker's last machine preflight found missing that Attempts run without. */
export const preflightFindingsLabel = "Preflight findings";

export const provisionedHarnessCheckDescription =
  "Harness checks run on the first machine, then on the next machine created after the configured interval since the last successful check.";

export const approvalLabel = (approval: LoopApproval): string =>
  approval === "none" ? "Not required" : approval === "required" ? "Required" : "Conditional";

/**
 * Returns a loop trigger's `label`, `without`, and `if` entries in authored order, each as a key
 * and its value, leaving out the empty ones.
 */
export const triggerConditionEntries = ({
  label,
  without,
  condition,
}: Pick<LoopFileView, "label" | "without" | "condition">): ReadonlyArray<
  readonly [string, string]
> => [
  ...(label.length === 0 ? [] : [["label", label.join(", ")] as const]),
  ...(without.length === 0 ? [] : [["without", without.join(", ")] as const]),
  ...(condition === null ? [] : [["if", condition] as const]),
];

export const permissionsLabel = {
  write: "Write: push and merge",
  read: "Read: review and comment, no push",
} satisfies Record<LoopPermissions, string>;

type Capability = Exclude<Extract<PreflightCheckView, { _tag: "Failed" }>["capability"], null>;

const capabilityLabel = {
  machine: "machine",
  toolchain: "toolchain",
  memory: "memory",
  disk: "disk space",
  "harness-login": "harness login",
  credentials: "credentials",
  gateway: "gateway",
  container: "Docker",
  provider: "provider",
} satisfies Record<Capability, string>;

const containerLimitValue = {
  cpus: (cpus: number) => `${cpus} ${cpus === 1 ? "CPU" : "CPUs"}`,
  memoryMib: (mib: number) => `${mib} MiB`,
  pids: (pids: number) => `${pids} processes`,
} satisfies Record<ContainerLimit, (value: number) => string>;

const containerLimitName = {
  cpus: "CPUs",
  memoryMib: "memory",
  pids: "processes",
} satisfies Record<ContainerLimit, string>;

const conjunction = new Intl.ListFormat("en", { type: "conjunction" });

/** Returns the limits of each Attempt container, such as `2 CPUs, 4096 MiB, 4096 processes`. */
export const containerLimitsLabel = (limits: Readonly<Record<ContainerLimit, number>>): string =>
  CONTAINER_LIMITS.map((limit) => containerLimitValue[limit](limits[limit])).join(", ");

/**
 * Returns the container limits that `usine.yaml` sets, such as `3584 MiB`, and the names of the
 * ones that preflight derives from the machine, such as `CPUs and processes`. Each is null if
 * there are none.
 */
export const containerLimitSources = (container: ContainerView) => {
  const configured = CONTAINER_LIMITS.flatMap((limit) => {
    const value = container[limit];
    return value === null ? [] : [containerLimitValue[limit](value)];
  });
  const derived = CONTAINER_LIMITS.filter((limit) => container[limit] === null);
  return {
    configured: configured.length === 0 ? null : configured.join(", "),
    derived:
      derived.length === 0
        ? null
        : conjunction.format(derived.map((limit) => containerLimitName[limit])),
  };
};

/** Returns the missing capability of a failed check, for example `harness login`, or `check failed` if the check itself failed. */
export const failedCheckLabel = (check: Extract<PreflightCheckView, { _tag: "Failed" }>) =>
  check.capability === null ? "check failed" : capabilityLabel[check.capability];

/**
 * Returns the Worker's location from `usine.yaml`, such as `usine@eu-1`, or for a provisioned
 * Worker, its machines, such as `hetzner cx33 in nbg1, one machine per attempt`.
 */
export const workerPlace = (worker: WorkerConfigurationView): string => {
  switch (worker.kind) {
    case "local":
      return "This machine";
    case "exe.dev":
      return `exe.dev VM ${worker.name}`;
    case "ssh": {
      const { provisioner } = worker;
      if (provisioner === null) return worker.destination ?? "";
      const machine =
        provisioner._tag === "hetzner"
          ? `hetzner ${provisioner.serverType} in ${provisioner.location}`
          : provisioner._tag === "boxd"
            ? ["boxd", provisioner.size, provisioner.region]
                .filter((part) => part !== null)
                .join(" ")
            : `boat ${provisioner.size}`;
      return `${machine}, one machine per attempt`;
    }
    case "cloudflare":
      return "A Cloudflare sandbox per attempt";
  }
};

interface PreflightSummary {
  readonly state: "passed" | "degraded" | "deferred" | "failed" | "unchecked";
  readonly checkedAt: string | null;
}

/**
 * Returns a summary of the Worker's newest failed check, else its degraded check, else its newest
 * passed or deferred check, else `unchecked`. Of checks at the same instant, the first wins: the
 * prerequisites, then the harnesses in order.
 */
export const preflightSummary = (worker: WorkerConfigurationView): PreflightSummary => {
  const checks = [
    ...(worker.prerequisites === null ? [] : [worker.prerequisites]),
    ...worker.harnesses.map(({ check }) => check),
  ];
  const failed = checks.filter(({ _tag }) => _tag === "Failed");
  const newest = (list: ReadonlyArray<PreflightCheckView>) =>
    list.reduce<string | null>(
      (latest, { checkedAt }) => (latest === null || checkedAt > latest ? checkedAt : latest),
      null,
    );
  if (failed.length > 0) return { state: "failed", checkedAt: newest(failed) };
  const degraded = checks.filter(({ _tag }) => _tag === "Degraded");
  if (degraded.length > 0) return { state: "degraded", checkedAt: newest(degraded) };
  const latest = checks.reduce<PreflightCheckView | undefined>(
    (found, check) => (found === undefined || check.checkedAt > found.checkedAt ? check : found),
    undefined,
  );
  if (latest !== undefined)
    return {
      state: latest._tag === "Deferred" ? "deferred" : "passed",
      checkedAt: latest.checkedAt,
    };
  return { state: "unchecked", checkedAt: null };
};

/** Returns the count text for the Loops heading, for example `5 loops, 1 paused, 1 not loaded`. */
export const loopCounts = (
  loops: ReadonlyArray<{ readonly paused: boolean }>,
  quarantined: number,
): string => {
  const paused = loops.filter(({ paused: isPaused }) => isPaused).length;
  return [
    plural(loops.length, "loop"),
    ...(paused > 0 ? [`${paused} paused`] : []),
    ...(quarantined > 0 ? [`${quarantined} not loaded`] : []),
  ].join(", ");
};

export const upgradesTitle = "Server upgrades";
export const upgradeWhenIdle = "Upgrade when idle";
export const upgradeNow = "Upgrade now";
export const upgradeChanges = "View changes";
export const upgradeIdleHelp =
  "Wait for running attempts to finish. No new attempt starts while waiting.";
export const upgradeNowHelp = "Restart now. Running attempts reattach after the server restarts.";
export const upgradeUnsupported =
  "App upgrades require a global npm install managed by systemd. Use usine status and usine upgrade for this instance.";
export const upgradeCurrent = "No newer version is available.";
export const upgradeOff = "Upgrade checks are off.";
export const upgradeWaiting = "Waiting for running attempts to finish. No new attempts will start.";
export const upgradeInstalling =
  "Installing and restarting. This page reconnects when the server answers.";
export const upgradeRolledBack = (previous: string, target: string, reason: string) =>
  `Upgrade to ${target} failed. Restored ${previous}. ${reason}`;

export const upgradeRunningLabel = "Running version";
export const upgradeChannelLabel = "Channel";
export const upgradeModeLabel = "Mode";
export const upgradeAvailable = (version: string) => `Version ${version} is available.`;

const entityNoun = {
  loop: "loop",
  agent: "agent",
  worker: "worker",
  project: "project",
  repository: "repository",
  label: "label",
  binding: "role binding",
  settings: "settings",
  plugin: "plugin",
} satisfies Record<ConfigurationEntityKind, string>;

/** The empty state of each list page: a title and what one entry does. */
export const emptyListCopy = {
  loop: {
    title: "No loops",
    description:
      "A loop starts an agent run for each item in a project that matches a trigger. New loops start paused.",
  },
  agent: {
    title: "No agents",
    description: "An agent sets the instructions, harness, model, and effort for runs.",
  },
  worker: {
    title: "No workers",
    description: "A worker is a machine that runs attempts, such as this machine or an SSH host.",
  },
  project: {
    title: "No projects",
    description: "A project groups repositories under one board, with the loops that run on them.",
  },
  repository: {
    title: "No repositories",
    description:
      "usine polls each registered repository for the issues and pull requests on boards.",
  },
  label: {
    title: "No labels",
    description: "usine creates each declared label in the repositories of its project.",
  },
  binding: {
    title: "No role bindings",
    description:
      "A role binding grants a member admin access to the instance, or a viewer, operator, or maintainer role on one project.",
  },
  plugin: {
    title: "No plugins",
    description:
      "A plugin contributes streams and operations to the instance. The plugins that ship with usine always load.",
  },
} satisfies Record<
  Exclude<ConfigurationEntityKind, "settings">,
  { title: string; description: string }
>;

export const repositoryCount = (count: number): string =>
  count === 1 ? "1 repository" : `${count} repositories`;

export const unassignedCopy = {
  title: "Repositories without a project",
  description:
    "Register a repository here, then add it to a project in the project's Settings. Loops run only on the repositories of a project.",
};

/** What each step of a configuration save does, as a slow save shows it. */
const saveSteps = {
  wait: "waiting for another configuration change to finish",
  read: "reading the stored configuration",
  parse: "checking the configuration",
  restart: "checking for changes that need a restart",
  "worker-preflight": "checking the workers",
  store: "storing the revision",
  apply: "applying the revision",
} as const satisfies Record<RevisionStep, string>;

export const editorCopy = {
  localOperator: "Local operator",
  edit: "Edit",
  save: "Save",
  saving: "Saving…",
  savingSlowly: "Still saving…",
  saveStep: (step: RevisionStep) => `Still saving: ${saveSteps[step]} (${step}).`,
  cancel: "Cancel",
  discard: "Discard changes",
  delete: "Delete",
  confirmDelete: "Confirm delete",
  continue: "Continue",
  history: "History",
  revert: "Revert",
  confirmRevert: "Confirm revert",
  message: "Message (optional)",
  name: "Name",
  source: "Configuration text",
  draft: "Unsaved draft",
  unreadable: "This text doesn't load in the form. Fix it here, or save it as text.",
  reload: "Reload text",
  deletedConflict:
    "This entity was deleted. Reload text to start a new version; your draft remains available below.",
  conflict:
    "The configuration changed since this editor opened. Review the newer revision before saving. Reloading keeps your unsaved draft below for copying.",
  paused: "New loops start paused. Review the loop before resuming it.",
  quarantined:
    "This loop opens no runs until you save a text that loads. Saving keeps its paused or running state.",
  emptyHistory: "No revisions",
  more: "Older revisions",
  loading: "Loading…",
  noDiff: "No text changes",
  saved: "Saved",
  deleted: "Deleted",
  reverted: "Revision reverted",
  deleteWarning: (name: string) => `Delete ${name}?`,
  references: (names: readonly string[]) =>
    names.length === 0
      ? "No loops or projects reference this entity."
      : `Referenced by: ${names.join(", ")}.`,
  revertWarning:
    "Revert restores every entity in this revision. Later changes can prevent a revert.",
  alreadyExists: "This name already exists. Open the entity to edit it.",
  create: (kind: ConfigurationEntityKind) => `New ${entityNoun[kind]}`,
  revision: (number: number) => `Revision ${number}`,
};

export const supervisorCopy = {
  notConfigured: "Not configured",
  unsetEffect: "The instance runs no supervisor. Set settings.supervisor to start one.",
  effect:
    "The harness, model, and effort of the supervisor, which observes and operates the factory with the operator tools that a member's token allows, and reads the instance's source.",
  toolsKey: "Supervisor tools",
  readTools: "Read and search",
  readToolsEffect:
    "The harness lists only its tools that read and search files, in the supervisor's read-only container.",
  ownTools: "All of the harness's own tools",
  hostTools: "All of the harness's tools",
  hostToolsEffect:
    "Supervisor turns have the harness's tools, like local runs. Only instance admins can ask the supervisor.",
  placementKey: {
    host: "Supervisor host",
    container: "Supervisor container",
  } satisfies Record<SupervisorPlacementKind, string>,
  available: "Available",
  availableEffect: {
    host: "Supervisor sessions run on the orchestrator host with the harness's own login, like local runs.",
    container:
      "Supervisor sessions run in a read-only container on the orchestrator host, with no network but the model route.",
  } satisfies Record<SupervisorPlacementKind, string>,
  unavailable: "Unavailable",
};

export const agentCopy = {
  models: "Models",
  modelsNote: "Merged tasks, by the model of the first attempt with this agent",
  modelsError: "Could not load the model statistics",
};

/** Returns text such as `No merged task with an attempt by this agent in the last 30 days`. */
export const noModelTasksLine = (window: StatisticsWindow): string =>
  `No merged task with an attempt by this agent ${windowPhrase(window)}`;

export const preflightTiming =
  "At startup, on demand, and when a revision changes worker slots or adds a worker or agent brain";

export const formCopy = {
  text: "Edit as text",
  form: "Edit as form",
  choose: chooseLabel,
  name: "Name",
  identity: "The name identifies this entity. Choose a name when creating it.",
  harness: "Harness",
  effort: "Effort",
  model: "Model",
  persona: "Persona",
  modelHint: "Suggestions use models configured for this harness. Any model ID is accepted.",
  preview: "Preview persona",
  hidePreview: "Hide preview",
  loading: "Loading choices…",
  secret: "Enter an environment variable name. The value lives in .env.",
  restartWorker:
    "For an existing worker, changes other than the slot count and Paused require a restart. Those apply live.",
  restartSettings: "Changes to tracing require a restart.",
  derived: "Derived at preflight when unset",
  lastPreflight: "Last preflight",
  repositories: "Repository",
  noRepositories: "All installation repositories are registered.",
  tags: "Tags (comma-separated)",
  lanes: "Lanes",
  addLane: "Add lane",
  removeLane: "Remove lane",
  laneName: "Lane name",
  labels: "Labels",
  states: "Item states",
  noLabels: "No labels on this repository",
  moveUp: "Move up",
  moveDown: "Move down",
  reorder: "Reorder lane",
  orderHint: "Drag a lane handle, or focus it and use Space, Arrow Up or Arrow Down, then Space.",
  gateway: "Gateway",
  provisioner: "Machine provider",
  existing: "Existing machine",
  container: "Container",
  add: "Add",
  remove: "Remove",
  key: "Key",
  value: "Value",
  providerKeys: "Provider environment variables",
};

/** What `settings.ci_poll_interval` does, for the Settings form and page. */
export const ciPollIntervalEffect =
  "Seconds between the starts of two checks of the CI of pull requests that wait for it.";

export const settingsFormFields = [
  {
    path: "settings.ci_poll_interval",
    label: "CI poll interval (seconds)",
    kind: "number",
    description: ciPollIntervalEffect,
  },
  {
    path: "settings.max_children",
    label: "Maximum child sessions",
    kind: "number",
    description: "Maximum child sessions per attempt. Starting one more fails the attempt.",
  },
  {
    path: "settings.max_attempt_minutes",
    label: "Attempt limit (minutes)",
    kind: "number",
    description:
      "Minutes an attempt may run before the runaway guard fails it. Leave blank for no ceiling.",
  },
  {
    path: "settings.max_attempt_tokens",
    label: "Attempt token limit",
    kind: "number",
    description: "Tokens per attempt, all its sessions combined. Leave blank for no ceiling.",
  },
  {
    path: "settings.max_background_wait_minutes",
    label: "Background wait limit (minutes)",
    kind: "number",
    description:
      "Minutes a child that answered waits for its background tasks to start a turn. Then it returns its answer and its background tasks stop. Leave blank for no limit.",
  },
  {
    path: "settings.output_retention_days",
    label: "Output retention (days)",
    kind: "number",
    description:
      "Days after an issue or pull request closes before usine removes the content of its step outputs. Leave blank to keep all content.",
  },
  {
    path: "settings.upgrade_channel",
    label: "Upgrade channel",
    options: UpgradeChannel.literals,
    description: "npm channel used to check for upgrades.",
  },
  {
    path: "settings.upgrade_mode",
    label: "Upgrade mode",
    options: UpgradeMode.literals,
    description: "Disable upgrade checks, propose upgrades, or install automatically when idle.",
  },
  {
    path: "settings.web_pages",
    label: "Web pages",
    options: WebPages.literals,
    description:
      "Show every page, or only Overview, boards, tasks, runs, and loops. With essential, this page is hidden: run usine config edit settings instance to change it back.",
  },
  {
    path: "operator",
    label: "Operator GitHub login",
    description:
      "The login recorded on approvals and messages, and the only login that can answer an ask on GitHub.",
  },
] as const;

/** What each `settings.web_pages` value shows, for the Settings page. */
export const webPagesEffect = {
  all: "The web UI shows every page.",
  essential:
    "The web UI shows only Overview without statistics, each project's board and Tasks list, task pages, and run pages. Run usine config edit settings instance to show every page again.",
} as const;

export const settingsExtraCopy = {
  usageCredits:
    "Allow usage credits: Claude Code children keep working after the plan's usage limit",
  supervisor: "Run a supervisor",
  tracing: "Export traces",
  otlp: "OTLP URL",
  otlpHint: "Collector endpoint that receives every span as OTLP/HTTP protobuf.",
  service: "Service name",
  serviceHint: "The service.name resource attribute of every exported span.",
  githubPlugin: "The GitHub plugin's entry holds how often GitHub is polled and the webhooks mode.",
};

export const workerFormCopy = {
  kind: "Worker kind",
  slots: "Concurrent attempts",
  slotsHint: "Maximum attempts running on this worker at once.",
  paused: "Paused: take no new attempts; running attempts finish",
  root: "Working directory",
  destination: "SSH destination",
  identity: "SSH identity file",
  port: "SSH port",
  image: "Container image",
  cpus: "Container CPUs",
  memory: "Container memory (MiB)",
  pids: "Container process limit",
  url: "Worker URL",
  clientId: "Access client ID variable",
  clientSecret: "Access client secret variable",
  instanceType: "Instance type",
  token: "Provider token variable",
  serverType: "Server type",
  location: "Location",
  snapshot: "Snapshot",
  network: "Network",
  firewall: "Firewall",
  sshKey: "SSH key name",
  sshUser: "SSH user",
  size: "Machine size",
  boxdSizeHint:
    "The snapshot's size as <vcpu>x<GiB>, such as 2x8 or 1x32. Preflight fails when the snapshot has another size. Leave empty to accept the snapshot's size.",
  endpoint: "Endpoint",
  endpointHint:
    "The account endpoint of a self-hosted or bring-your-own-cloud boxd cluster, such as https://boxd.example.com:9443. Leave empty for the hosted service.",
  region: "Region",
  regionHint:
    "A region enabled for your boxd org, as listed by boxd manage regions. fra and nyc are the hosted regions. Leave empty to create machines where the endpoint runs them.",
  isolated: "Isolated",
  egress: "Egress allowlist (comma-separated, empty for unrestricted)",
  domain: "Gateway domain",
  gatewayDestination: "Gateway SSH destination",
  adminPort: "Gateway admin port",
  adminToken: "Gateway token variable",
  providers: "Gateway LLM providers (comma-separated)",
  tailnet: "Join a tailnet",
  gatewayAddress: "Tailnet gateway address",
  tailnetId: "Tailnet client ID variable",
  tailnetSecret: "Tailnet client secret variable",
  apiKeyVariable: (provider: string) => `${provider} API key variable`,
  labels: "Machine labels",
  sshWait: "SSH wait (seconds)",
  backoffMin: "Minimum creation backoff (seconds)",
  backoffMax: "Maximum creation backoff (seconds)",
  checkInterval: "Machine check interval (seconds)",
};

export const loopFormCopy = {
  check: "Check run",
  checkHint:
    "The GitHub check run that usine posts on the pull request's head for each run, such as usine/walkthrough. Blank posts none.",
  priority: "Priority",
  priorityHint:
    "An integer or CEL expression returning int. Higher values go first; blank means 0.",
  evaluatedPriority: (value: number) => `Priority ${value}`,
  stream: "Stream",
  condition: "Condition (CEL)",
  triggerLabels: "Labels: at least one",
  triggerWithout: "Without: none of",
  triggerLabelsHint:
    "Labels compare ignoring case. With a label chosen, the condition is optional and can hold the checks that aren't labels.",
  noDeclaredLabels: "No labels declared. Declare them in the Flow view to choose them here.",
  prompt: "Prompt (Markdown)",
  repositories: "Repositories",
  tags: "Tags",
  allRepositories: "Leave both selectors empty to include every repository in the project.",
  approval: "Approval",
  approvalNone: "Not required",
  approvalRequired: "Always required",
  approvalConditional: "When a condition is true",
  approvalCondition: "Approval condition (CEL)",
  approvalHint:
    "A true condition or an evaluation error requires approval. False allows the run to start.",
  step: "Step name",
  agent: "Agent",
  cycles: "Cycle limit",
  permissions: "Permissions",
  checking: "Checking…",
  checked: "No problems found",
  preview: "Preview",
  previewing: "Loading preview…",
  fields: {
    before: "Choose a",
    field: "field",
    after: "to insert at the cursor, or press Ctrl+Space.",
    search: "Search fields",
    none: "No matching field.",
  },
  count: (total: number, shown: number) =>
    `${total} matching ${total === 1 ? "item" : "items"}${total > shown ? ` · showing ${shown}` : ""}`,
  sample: "Render prompt",
  rendered: "Rendered prompt",
  empty: "No stored items match this loop.",
  noData: (repositories: readonly string[]) =>
    `No stored items for this stream yet: ${repositories.join(", ")}.`,
  noItems: (stream: string) =>
    `${stream} loops run without items. There are no polled items to preview.`,
  confirm: "Resume loop",
  resume: "Resume",
  cancel: "Cancel",
  resumeHint:
    "Resuming allows this loop to open runs for matching items and starts the runs it held.",
  pauseHint:
    "Pausing stops this loop from opening runs and holds its runs that have no running attempt. Running attempts finish.",
  paused: "New loops start paused. Resume the loop after reviewing its preview.",
};

export const projectCopy = {
  noRepositories: "No repositories",
  addRepository:
    "To add a repository, choose it under Add a repository in the form, then save. A repository that usine doesn't have yet is registered first, in Instance > Settings.",
  invalidId: "Use lowercase letters, numbers, and hyphens for the project ID",
  title: "Projects",
  chooseProject: "Choose a project",
  missing: "Project not found",
  board: "Open the board",
  lanes: "Lanes",
  unassignedProject: "Not assigned to a project",
  id: "Project ID",
  name: "Display name",
  repositories: "Repositories",
  choose: "Add a repository",
  unassigned: "No unassigned repositories",
  lanesHint: "Lane labels apply to every repository in the project.",
  up: "Move repository up",
  down: "Move repository down",
  remove: "Remove repository",
  project: "Project",
};

export const hintStatusCopy = {
  lastHint: "Last hint received",
  never: "None since startup",
  hintEffect:
    "The last self-write or webhook hint that the GitHub plugin received since startup. Polling runs independently.",
};

/** The title, on the Settings page, of the rows that report state instead of a stored value. */
export const settingsStatusTitle = "Status";

export const upgradeCancel = "Cancel pending upgrade";
export const upgradeTarget = (version: string): string => `Requested version: ${version}`;
export const runPreflightLabel = "Run preflight";
export const runningPreflightLabel = "Running preflight…";
export const preflightCommand = (worker: string) => `Run preflight on ${worker}`;

export const grantCopy = {
  title: "Standing grants",
  description:
    "A standing grant runs a supervisor call of its operation in its project without a permission request, while the member who allowed it has the access.",
  operation: "Operation",
  project: "Project",
  grantedBy: "Allowed by",
  created: "Created",
  lastUsed: "Last used",
  never: "Never",
  inactive: "Inactive",
  inactiveHint: (member: string) => `${member} lacks the access that this operation needs`,
  revoke: "Revoke",
  confirmRevoke: "Confirm revocation",
  keep: "Keep grant",
  empty: {
    title: "No standing grants",
    description:
      "Allow always on a permission request in a conversation to let supervisor calls of that operation in that project run without a request.",
  },
  calls: "Allowed calls",
  callsDescription:
    "Calls that supervisor turns ran after a member allowed them or a standing grant covered them, latest first.",
  call: "Call",
  allowed: "Allowed",
  outcome: "Outcome",
  conversation: "Conversation",
  open: "Open",
  openConversation: "Open conversation",
  noCalls: "No allowed calls",
  instance: "Instance",
};

export const bindingCopy = {
  title: "Role bindings",
  member: "Member",
  instance: "Instance",
  role: "Role",
  scope: "Scope",
  unenrolledMember: "Member not enrolled",
  roles: {
    admin: "Admin",
    viewer: "Viewer",
    operator: "Operator",
    maintainer: "Maintainer",
  },
  noMembers: "Add a member before creating a binding.",
  members: "Open Members",
  loadingMembers: "Loading members…",
  retryMembers: "Retry loading members",
  instanceHint: "Instance scope grants admin access. Project scope grants access to one project.",
};

export const machineReuseCopy = {
  idle: "Idle",
  limits: "Reuse stops at the configured attempt or age limit",
  attempts: "Attempts",
};

export const historyCopy = {
  title: "History",
  view: "View history",
  forEntity: (key: string) => `View history for ${key}`,
  changedBy: (actor: string) => `Changed by ${actor}`,
  unavailable: "· Last change unavailable",
  today: "Today",
  yesterday: "Yesterday",
  revision: "Revision",
  noMessage: "No message",
  kinds: {
    loop: "Loop",
    agent: "Agent",
    worker: "Worker",
    project: "Project",
    repository: "Repository",
    label: "Label",
    binding: "Role binding",
    settings: "Settings",
    plugin: "Plugin",
  },
};

/** How many loops, labels, and lane maps of the Flow view one sentence counts. */
export type FlowCounts = {
  readonly loops: number;
  readonly labels: number;
  /** One for the project's lanes, or zero. */
  readonly lanes: number;
};

const flowTotal = ({ loops, labels, lanes }: FlowCounts) => loops + labels + lanes;

/** Lists `counts` in a sentence, such as `1 loop, 2 labels, and the lanes`. */
const flowList = ({ loops, labels, lanes }: FlowCounts) => {
  const parts = [
    ...(loops > 0 ? [plural(loops, "loop")] : []),
    ...(labels > 0 ? [plural(labels, "label")] : []),
    ...(lanes > 0 ? ["the lanes"] : []),
  ];
  const last = parts.at(-1) ?? "";
  return parts.length <= 2 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")}, and ${last}`;
};

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A list of loop names in a sentence, such as `start-dev and review-pr`. */
const loopList = (loops: ReadonlyArray<string>) =>
  loops.length <= 2
    ? loops.join(" and ")
    : `${loops.slice(0, -1).join(", ")}, and ${loops.at(-1) ?? ""}`;

export const flowCopy = {
  views: { label: "Loops view", list: "List", flow: "Flow" },
  canvas: "Label changes of the project's loops",
  noLoops: {
    title: "No loops in this project",
    description:
      "A loop starts an agent run for each item in the project that matches its trigger. New loops start paused.",
  },
  noLane: "No lane",
  notes: { unused: "No loop uses this label", "by-hand": "Added by hand" },
  /** Says which kinds of item carry a label, for example `On issues and pull requests`. */
  labelOn: (kinds: ReadonlyArray<"issue" | "pr">) =>
    `On ${kinds.map((kind) => (kind === "pr" ? "pull requests" : "issues")).join(" and ")}`,
  runsOn: (kind: "issue" | "pr") => (kind === "pr" ? "Runs on pull requests" : "Runs on issues"),
  alsoOn: "Also starts on",
  without: "Skips items with",
  changesNoLabel: "No label changes",
  moments: {
    start: { title: "At start", phrase: "when an attempt starts" },
    green: { title: "CI passes", phrase: "when CI passes on the pushed commit" },
    "green-pr": {
      title: "CI passes",
      phrase: "on the pull request when CI passes",
    },
    question: { title: "Question", phrase: "when an attempt ends with a question" },
    blocked: { title: "Blocked", phrase: "when an attempt ends with a blocker" },
  },
  outcomePhrase: (name: string) => `when the run ends with ${name}`,
  rowLabel: (loop: string, phrase: string) => `Label changes of ${loop} ${phrase}`,
  adds: "Adds",
  removes: "Removes",
  none: "None",
  chooseAdd: "Choose a label to add",
  chooseRemove: "Choose a label to remove",
  stopAdding: (label: string) => `Stop adding ${label}`,
  stopRemoving: (label: string) => `Stop removing ${label}`,
  paused: "paused",
  notSaved: "Not saved",
  changedMark: "Changed",
  unsaved: "Unsaved changes",
  save: "Save",
  saving: "Saving…",
  discard: "Discard",
  leave: {
    title: "Discard unsaved changes?",
    description: "Leaving this page drops the changes that you haven't saved.",
    stay: "Keep editing",
    discard: "Discard",
  },
  saveSummary: (saved: FlowCounts, failed: FlowCounts) =>
    [
      ...(flowTotal(saved) > 0 ? [`Saved ${flowList(saved)}.`] : []),
      ...(flowTotal(failed) > 0
        ? [
            `${capitalized(flowList(failed))} not saved.${failed.loops > 0 ? " Select a loop marked Not saved to see why." : ""}`,
          ]
        : []),
    ].join(" "),
  label: {
    newLabel: "New label",
    defaultName: "new-label",
    undeclared:
      "Loops use this label, but it isn't declared, so usine doesn't create it in the project's repositories.",
    name: "Name",
    renames: "Loops that use this label are updated with the new name.",
    customColor: "Custom color",
    newLane: (name: string) => `New lane "${name}"`,
    color: "Color",
    noColor: "No color",
    /** The accessible name of a color swatch: its hex color. */
    swatch: (color: string) => `#${color}`,
    description: "Description",
    lane: "Lane",
    laneHint: "Its column on the board.",
    add: "Add label",
    declare: "Declare label",
    done: "Done",
    cancel: "Cancel",
    remove: "Delete label",
    removeTitle: (name: string) => `Delete the declaration of ${name}?`,
    removeNew: "It isn't saved yet.",
    removeUnused: "No loop uses it. GitHub keeps the label on the items that have it.",
    removeUsed: (loops: ReadonlyArray<string>) =>
      loops.length === 1
        ? `${loopList(loops)} still uses it. The loop keeps the label, and it shows here as not declared. GitHub keeps the label.`
        : `${loopList(loops)} still use it. The loops keep the label, and it shows here as not declared. GitHub keeps the label.`,
    problems: {
      blank: "Enter a name.",
      long: "GitHub allows at most 50 characters.",
      taken: "Another label has this name.",
      color: "Use six hex digits, such as 0e8a16.",
      description: "GitHub allows at most 100 characters.",
    },
    notSaved: (name: string) => `Label ${name} not saved.`,
    lanesNotSaved: "The lanes not saved.",
    conflict: "The configuration changed since this page read it. Reload drops this change.",
    reloadLabel: "Reload label",
    reloadLanes: "Reload lanes",
  },
  panel: {
    close: "Close the loop",
    chooseStart: "Choose a label to start on",
    chooseSkip: "Choose a label to skip items with",
    stopStarting: (label: string) => `Stop starting on ${label}`,
    stopSkipping: (label: string) => `Stop skipping items with ${label}`,
  },
  drawer: {
    sections: {
      triggers: "Triggers",
      task: "Agent task",
      labels: "Label changes",
      more: "More settings",
    },
    runsOn: "Runs on",
    startsOn: "Starts on items with",
    skips: "Skips items with",
    condition: (optional: boolean) => (optional ? "Condition (CEL), optional" : "Condition (CEL)"),
    agent: "Agent",
    editAgent: "Edit agent",
    notInRoster: (agent: string) => `${agent} (not in the roster)`,
    missingAgent: (agent: string) =>
      `${agent} isn't in the roster, so the loop can't start a run. Choose an agent.`,
    prompt: "Prompt",
    promptCounts: (lines: number, fields: number) =>
      `${lines} ${lines === 1 ? "line" : "lines"}, ${fields} ${fields === 1 ? "field" : "fields"}`,
    done: "Done",
    editPrompt: "Edit the prompt",
    emptyPrompt: "The prompt is empty. Click to write it.",
    promptFormat: "Markdown.",
    larger: "Write in a larger editor",
    promptOf: (loop: string) => `Prompt of ${loop}`,
    groups: { start: "start", outcomes: "outcomes", ci: "ci", stops: "stops" },
    noCi: "This loop doesn't wait for CI. Turn it on in Settings to change labels when CI passes.",
    noOutcome:
      "No outcome yet. An outcome is an end of the run that the agent names in its report.",
    noOutcomes: "An issue loop that waits for CI ends when CI passes, so it has no outcomes.",
    noChange: "No label changes",
    timeline: "Label changes during a run",
    editRow: (title: string, phrase: string) => `${title}: edit the label changes ${phrase}`,
    declaredOutcome: "Outcome declared by this loop",
    renameOutcome: "Rename or describe",
    removeOutcome: "Remove outcome",
    noLabels: "No label changes",
    declareLabels: "Add label changes",
    pause: "Pause",
    resume: "Resume",
    approval: "Approval",
    approvalHints: {
      none: "",
      required: "A member approves each run before its first attempt.",
      condition: "Required when the condition is true or can't be evaluated.",
    },
    approvals: {
      none: "Not required",
      required: "Always required",
      condition: "When a condition is true",
    },
    approvalCondition: "Approval condition (CEL)",
    waitForCi: "Wait for CI after the agent pushes",
    noWait: "Doesn't wait for CI after the agent pushes.",
    fixLoop: "Fix loop",
    fixLoopHint: "Runs when CI fails on the pushed commit.",
    timeout: "Timeout, minutes",
    timeoutHint: "At most 1,440.",
    cycles: "Cycle limit",
    cyclesHint: "Maximum runs per item. A member can reset the count.",
    permissions: "Permissions",
    permissionHints: {
      read: "Comments and reviews, no pushes.",
      write: "Pushes, merges, and workflow changes.",
    },
    permissionNames: { write: "Write", read: "Read" },
    check: "Check run",
    checkHint:
      "The GitHub check run that usine posts on the pull request's head for each run, such as usine/walkthrough. Blank posts none.",
    noCheck: "None",
    priority: "Priority",
    priorityHint: "Integer or CEL expression. Runs with a higher priority start first. Default: 0.",
    refused: "The server refused this loop:",
  },
  outcome: {
    add: "Add outcome",
    name: "Name",
    when: "When the agent picks it",
    done: "Done",
    cancel: "Cancel",
    problems: {
      name: "Use a kebab-case name, such as passed or head-moved.",
      taken: "Another outcome of this loop has this name.",
      when: "Describe when the agent picks this outcome.",
    },
  },
  conflict:
    "The configuration changed since this page read the loop. Review the newer revision: Reload loop shows it and drops your changes to this loop.",
  reload: "Reload loop",
  schedules: {
    title: "Schedule loops",
    description: "They start on a clock and change no labels.",
  },
  quarantined: { title: "Not loaded", consequence: "No runs until the file loads." },
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  fit: "Fit the flow in view",
};

const pluginPermissionLabel = {
  read: "Read",
  operate: "Operate",
  maintain: "Maintain",
  admin: "Instance admin",
} satisfies Record<Permission, string>;

const operationScopeLabel = {
  instance: "the instance",
  repository: "the repository",
  target: "the task's target",
} satisfies Record<OperationScope, string>;

export const pluginCopy = {
  title: "Plugins",
  plugin: "Plugin",
  package: "Package",
  version: "Version",
  level: "Contract",
  adapter: "Adapter",
  status: "Status",
  lastPreflight: "Last preflight",
  origin: "Origin",
  bundled: "Ships with usine",
  declared: "Declared in usine.yaml",
  unknownVersion: "Unknown",
  noAdapter: "None",
  load: {
    Loaded: "Loaded",
    Refused: "Refused",
    Failed: "Failed",
  } satisfies Record<PluginLoadView, string>,
  running: "Running",
  stopped: "Stopped",
  notChecked: "Not checked",
  outcome: {
    Passed: "Passed",
    Degraded: "Degraded",
    Failed: "Failed",
  } satisfies Record<PluginPreflightView["outcome"], string>,
  missingTitle: "Plugin not found",
  missing: (name: string) => `This instance loads no plugin named ${name}.`,
  allPlugins: "See all plugins",
  refused: "The server refused this plugin before it ran any of its code:",
  failed: "This plugin failed:",
  noManifest: "The server didn't read this plugin's manifest, so it shows no settings or reach.",
  settings: "Settings",
  noSettings: "This plugin has no settings.",
  otherSettings: (keys: readonly string[]) =>
    `To change ${keys.join(", ")}, edit the entry as text with Edit.`,
  createdOnSave: "This plugin has no entry in usine.yaml yet. Saving its settings adds one.",
  save: "Save settings",
  saving: "Saving…",
  saved: "Saved",
  discard: "Discard changes",
  message: "Revision message",
  choose: "Choose…",
  secrets: "Secrets",
  secretSet: "Set",
  secretUnset: "Not set",
  secretNoVariable: "No variable",
  secretRequired: "Required",
  reach: "Reach",
  egress: "Hosts that it can reach",
  noEgress: "No hosts outside this instance.",
  webhook: (name: string) => `Receives deliveries at POST /webhooks/${name}.`,
  streams: "Streams",
  operations: "Operations",
  operation: "Operation",
  right: "Right",
  confirm: "Asks first",
  operationRight: (permission: Permission, scope: OperationScope) =>
    `${pluginPermissionLabel[permission]} on ${operationScopeLabel[scope]}`,
  preflight: "Preflight",
  preflightTiming: "At startup, on demand, and when the plugin's entry changes",
  runPreflight: "Run preflight",
  runningPreflight: "Running preflight…",
  preflightCommand: (name: string) => `Run preflight on the ${name} plugin`,
  noPreflight: "No preflight since usine up started.",
  noFindings: "No findings.",
};
