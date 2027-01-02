import type { SupervisorPlacementKind } from "@usine/core/agent";
import { chooseLabel } from "~/lib/configuration/strings";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import type { LoopApproval, LoopPermissions } from "@usine/core/loop";
import type { UpgradeChannel } from "@usine/core/upgrade";
import { CONTAINER_LIMITS, type ContainerLimit, type WorkerKind } from "@usine/core/worker";
import type {
  ContainerView,
  LoopFileView,
  PreflightCheckView,
  WorkerConfigurationView,
} from "@usine/api/configuration";
import type { StatisticsWindow } from "@usine/api/statistics";
import type { ConfigurationEntityKind, FileStage } from "@usine/core/configuration";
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

/** The title of a configuration file error, by the stage that failed. */
export const fileStageLabel = {
  read: "Could not read the file",
  yaml: "Frontmatter is not valid YAML",
  frontmatter: "Frontmatter block missing or not closed",
  schema: "Invalid file name or field value",
  expression: "Invalid expression",
  reference: "Unknown agent, repository, or tag",
  plugin: "Plugin not loaded",
} satisfies Record<FileStage, string>;

/** The heading of what a Worker's last machine preflight found missing that Attempts run without. */
export const preflightFindingsLabel = "Preflight findings";

export const provisionedHarnessCheckDescription =
  "Runs on the first machine, then after the configured check interval.";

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

export const upgradesTitle = "Server upgrades";
export const upgradeNow = "Upgrade now";
export const upgradeAfterAttempts = "Wait for running attempts";
export const upgradeChanges = "View changes";
export const upgradeUnsupported = "Upgrade this instance from a terminal.";
/** The link after {@link upgradeUnsupported}, to the docs guide with a section for each install. */
export const upgradeGuide = {
  label: "Upgrade an instance",
  url: "https://docs.usine.dev/guides/upgrade-an-instance/",
} as const;
export const upgradeCurrent = "Up to date.";
/** Replaces the upgrade status when the last read of it failed with `reason`. */
export const upgradeStale = (reason: string) => `Status may be out of date. ${reason}`;
export const upgradeOff = "Upgrade checks are off.";
export const upgradeRolledBack = (previous: string, target: string, reason: string) =>
  `Upgrade to ${target} failed. Restored ${previous}. ${reason}`;
export const upgradeFailed = (target: string | null, reason: string) =>
  `Upgrade${target === null ? "" : ` to ${target}`} failed. ${reason}`;

export const upgradeCopy = {
  running: "Running version",
  channel: "Channel",
  /** The name that users see for each channel, by npm release tag. */
  names: { latest: "Stable", next: "Pre-release" } satisfies Record<UpgradeChannel, string>,
  mode: "Mode",
} as const;
export const upgradeAvailable = (version: string) => `Version ${version} is available.`;

const entityNoun = {
  loop: "loop",
  agent: "agent",
  worker: "worker",
  project: "project",
  repository: "repository",
  label: "label",
  binding: "role binding",
  rule: "supervisor rule",
  settings: "settings",
  plugin: "plugin",
} satisfies Record<ConfigurationEntityKind, string>;

/** The empty state of each list page: a title and what one entry does. */
export const emptyListCopy = {
  loop: {
    title: "No loops",
    description: "Loops start agent runs for matching project items. New loops start paused.",
  },
  agent: {
    title: "No agents",
    description: "Agents define the harness, model, effort, and instructions for runs.",
  },
  worker: {
    title: "No workers",
    description: "Workers run attempts locally, over SSH, or in Cloudflare sandboxes.",
  },
  project: {
    title: "No projects",
    description: "Projects group repositories under one board and set of loops.",
  },
  repository: {
    title: "No repositories",
    description: "Registered repositories are polled for issues and pull requests.",
  },
  label: {
    title: "No labels",
    description: "Declared labels are synced to project repositories.",
  },
  rule: {
    title: "No supervisor rules",
    description: "Rules start supervisor turns on matching events.",
  },
  binding: {
    title: "No role bindings",
    description: "Role bindings assign instance admin or project roles to members.",
  },
  plugin: {
    title: "No plugins",
    description: "Plugins add streams and operations. Bundled plugins load automatically.",
  },
} satisfies Record<
  Exclude<ConfigurationEntityKind, "settings">,
  { title: string; description: string }
>;

export const repositoryCount = (count: number): string =>
  count === 1 ? "1 repository" : `${count} repositories`;

export const unassignedCopy = {
  title: "Repositories without a project",
  description: "Register a repository here, then assign it in a project's Settings.",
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
  unreadable: "Cannot load in the form. Fix the syntax here or save as text.",
  reload: "Reload text",
  deletedConflict: "Deleted on the server. Reload to start fresh; your draft is below.",
  conflict:
    "Changed on the server since you opened this editor. Reload for the latest version; your draft is kept below.",
  paused: "New loops start paused.",
  quarantined: "Not loaded. Fix and save to restore its previous state.",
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
  revertWarning: "Restores all entities from this revision unless a later change conflicts.",
  alreadyExists: "This name already exists. Open the entity to edit it.",
  create: (kind: ConfigurationEntityKind) => `New ${entityNoun[kind]}`,
  revision: (number: number) => `Revision ${number}`,
};

export const supervisorCopy = {
  notConfigured: "Not configured",
  unsetEffect: "Not configured.",
  effect: "Supervisor harness, model, and effort.",
  toolsKey: "Supervisor tools",
  readTools: "Read and search",
  readToolsEffect: "Read and search tools only, inside a read-only container.",
  ownTools: "All built-in harness tools",
  hostTools: "All harness tools",
  hostToolsEffect: "Full harness tools on the host. Instance admins only.",
  placementKey: {
    host: "Supervisor host",
    container: "Supervisor container",
  } satisfies Record<SupervisorPlacementKind, string>,
  available: "Available",
  availableEffect: {
    host: "Runs on the orchestrator host.",
    container: "Runs in a read-only container with model-only network access.",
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

export const preflightTiming = "Startup, on demand, and worker or agent changes";

export const workerTargetsCopy = {
  label: "Workers",
  any: "Any worker",
  anyLoopAllows: "Any worker that the loop allows",
  fromAgent: (agent: string): string => `Restricted by the agent ${agent}`,
  agentHint: "Leave empty to run on any worker that the loop allows.",
  loopHint: "Leave empty to run on any worker that the agent allows.",
};

export const formCopy = {
  text: "Edit as text",
  form: "Edit as form",
  choose: chooseLabel,
  name: "Name",
  identity: "Set when creating this entity.",
  harness: "Harness",
  effort: "Effort",
  model: "Model",
  persona: "Persona",
  preview: "Preview persona",
  hidePreview: "Hide preview",
  loading: "Loading choices…",
  secret: "Environment variable name (value set in .env).",
  restartWorker: "Slot count and Paused apply immediately. Other changes require a restart.",
  restartSettings: "Changes to tracing require a restart.",
  derived: "Derived at preflight when unset",
  lastPreflight: "Last preflight",
  repositories: "Repository",
  noRepositories: "All installation repositories are registered.",
  tags: "Tags (comma-separated)",
  mergeMethod: "Merge method",
  defaultMergeMethod: "Default",
  lanes: "Lanes",
  addLane: "Add lane",
  removeLane: "Remove lane",
  laneName: "Lane name",
  labels: "Labels",
  states: "States",
  addLabel: "Add label",
  searchLabels: "Search or enter a label",
  removeLabel: (name: string) => `Remove ${name}`,
  moveUp: "Move up",
  moveDown: "Move down",
  reorder: "Reorder lane",
  orderHint: "Drag handles or use Space and Arrow keys to reorder.",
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

/** What each `settings.web_pages` value shows, for the Settings page. */
export const webPagesEffect = {
  all: "All pages.",
  essential:
    "Overview, boards, tasks, and runs only. Run usine config edit settings instance to restore all pages.",
} as const;

/** What each `settings.repository_trust` value does, for the Settings page. */
export const repositoryTrustEffect = {
  members: "Loads the repository's configuration, except for pull requests from forks.",
  all: "Loads the repository's configuration, including for pull requests from forks.",
  none: "Doesn't load the repository's configuration.",
} as const;

export const settingsExtraCopy = {
  usageCredits: "Allow usage credits (continue on metered credits after plan limit)",
  supervisor: "Run a supervisor",
  supervisorPersona: "Supervisor persona",
  supervisorPersonaHint:
    "Markdown instructions for supervisor conversations. Applies on the next turn.",
  tracing: "Export traces",
  otlp: "OTLP URL",
  otlpHint: "OTLP/HTTP protobuf collector endpoint.",
  service: "Service name",
  serviceHint: "Value for the service.name span attribute.",
  githubPlugin: "GitHub polling and webhooks are in Instance > Plugins > github.",
};

export const workerFormCopy = {
  kind: "Worker kind",
  slots: "Concurrent attempts",
  slotsHint: "Max concurrent attempts on this worker.",
  paused: "Paused (do not start new attempts)",
  root: "Working directory",
  destination: "SSH destination",
  identity: "SSH identity file",
  minFreeDisk: "Min free disk (GiB, optional)",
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
  boxdSizeHint: "Format: <vcpu>x<GiB> (e.g. 2x8). Blank uses snapshot size.",
  endpoint: "Endpoint",
  endpointHint: "Self-hosted cluster URL (e.g. https://boxd.example.com:9443). Blank for hosted.",
  region: "Region",
  regionHint: "Hosted regions: fra, nyc. Blank uses the endpoint default.",
  isolated: "Isolated",
  managedSignIns: "Use boxd-managed sign-ins (requires non-isolated private machines)",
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

/** The managed sign-ins fact in the details of a boxd worker. */
export const managedSignInsCopy = {
  label: "Managed sign-ins",
  enabled: "Enabled",
  disabled: "Disabled",
};

export const loopFormCopy = {
  item: "Item access",
  itemModes: { exclusive: "Exclusive", shared: "Shared" },
  itemHint:
    "Exclusive runs alone (can modify the branch). Shared runs alongside other shared loops (read-only branch).",
  check: "Check run",
  checkHint: "GitHub check run name (e.g. usine/walkthrough). Blank disables check runs.",
  priority: "Priority",
  priorityHint: "Integer or CEL expression returning int. Higher runs first; blank is 0.",
  evaluatedPriority: (value: number) => `Priority ${value}`,
  stream: "Stream",
  condition: "Condition (CEL)",
  triggerLabels: "Labels: at least one",
  triggerWithout: "Without: none of",
  triggerLabelsHint: "Case-insensitive. Condition is optional when a label is selected.",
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
  approvalHint: "True or evaluation error requires approval. False starts immediately.",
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
  resumeHint: "Starts runs for matching items and resumes paused runs.",
  pauseHint: "Stops new runs and pauses queued runs. Running attempts finish.",
  paused: "New loops start paused.",
};

export const projectCopy = {
  noRepositories: "No repositories",
  addRepository:
    "Select a repository above and save. Register new repositories in Instance > Settings.",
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
  lanesHint: "Applies to all repositories in this project.",
  up: "Move repository up",
  down: "Move repository down",
  remove: "Remove repository",
  project: "Project",
};

export const hintStatusCopy = {
  lastHint: "Last hint received",
  never: "None since startup",
  hintEffect: "Last webhook or write hint since startup.",
};

/** The title, on the Settings page, of the rows that report state instead of a stored value. */
export const settingsStatusTitle = "Status";

export const gitHubIdentityCopy = {
  title: "GitHub identity",
  kind: { app: "App", personal: "Personal" } satisfies Record<GitHubIdentityKind, string>,
  loading: "Loading…",
  notLoaded: "Not loaded",
  check: "Check",
  checkCommand: "Check GitHub identity",
};

/** The label of the **Check** button of the upgrades, and the name of its command. */
export const upgradeCheck = { label: "Check", command: "Check for upgrades" } as const;
export const upgradeCancel = "Cancel pending upgrade";
export const runPreflightLabel = "Run preflight";
export const runningPreflightLabel = "Running preflight…";
export const preflightCommand = (worker: string) => `Run preflight on ${worker}`;

export const grantCopy = {
  title: "Standing grants",
  description: "Pre-approved supervisor operations for this project.",
  operation: "Operation",
  project: "Project",
  grantedBy: "Allowed by",
  created: "Created",
  lastUsed: "Last used",
  never: "Never",
  inactive: "Inactive",
  inactiveHint: (member: string) => `${member} no longer has permission for this operation`,
  revoke: "Revoke",
  confirmRevoke: "Confirm revocation",
  keep: "Keep grant",
  empty: {
    title: "No standing grants",
    description: "Select Allow always on a permission request in a conversation to add one.",
  },
  calls: "Allowed calls",
  callsDescription: "Approved supervisor operations, newest first.",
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
  instanceHint: "Instance grants admin access; project limits access to one project.",
};

export const workerAttemptsCopy = {
  title: "Attempts on this worker",
  item: "Item",
  agent: "Agent",
  elapsed: "Elapsed",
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
    rule: "Supervisor rule",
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

export const leaveCopy = {
  title: "Discard unsaved changes?",
  description: "Unsaved changes will be lost.",
  stay: "Keep editing",
  discard: "Discard",
};

export const flowCopy = {
  views: { label: "Loops view", list: "List", flow: "Flow" },
  canvas: "Label changes of the project's loops",
  noLoops: {
    title: "No loops in this project",
    description: "Loops start agent runs for matching project items. New loops start paused.",
  },
  noLane: "No lane",
  notes: { unused: "No loop uses this label", "by-hand": "Added by hand" },
  /** The target of the label changes of an outcome on the issues that the run opened. */
  openedIssue: "Opened issue",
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
  deleted: {
    message: (loop: string) =>
      `Loop ${loop} was deleted. Your unsaved changes to it can't be saved.`,
    discard: "Discard changes",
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
    undeclared: "Used by loops, not declared. Usine will not create it in project repositories.",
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
    removeUnused: "Not used by any loop. Existing labels on GitHub are not removed.",
    removeUsed: (loops: ReadonlyArray<string>) =>
      `Still used by ${loopList(loops)}. It will show as undeclared here; existing labels on GitHub are not removed.`,
    problems: {
      blank: "Enter a name.",
      long: "GitHub allows at most 50 characters.",
      taken: "Another label has this name.",
      color: "Use six hex digits, such as 0e8a16.",
      description: "GitHub allows at most 100 characters.",
    },
    notSaved: (name: string) => `Label ${name} not saved.`,
    lanesNotSaved: "Lanes not saved.",
    conflict: "Configuration changed on the server. Reloading discards this change.",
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
    noOutcome: "No outcomes yet. Agents report an outcome name when a run finishes.",
    noOutcomes: "Issue loops that wait for CI end when CI passes and have no outcomes.",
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
    noCiWithOutcomes: "A loop with outcomes can wait for CI only on pull requests.",
    noFixLoop: "Waiting for CI needs a loop on pull requests that fixes a failed run.",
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
    checkHint: "GitHub check run name (e.g. usine/walkthrough). Blank disables check runs.",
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
  conflict: "Changed on the server. Reload to view the latest version and discard your changes.",
  reload: "Reload loop",
  schedules: {
    title: "Schedule loops",
    description: "Run on a schedule and do not change labels.",
  },
  quarantined: { title: "Not loaded", consequence: "No runs until the file loads." },
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  fit: "Fit the flow in view",
};
