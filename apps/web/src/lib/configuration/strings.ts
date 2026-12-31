import type { SupervisorPlacementKind } from "@usine/core/agent";

/** The empty choice of a choice field. */
export const chooseLabel = "Choose…";

/** The control that chooses one of the suggested values, or another. */
export const valueSelectCopy = {
  default: "Default",
  use: (value: string) => `Use "${value}"`,
};

export const effortSelectCopy = {
  search: "Search or enter an effort",
  tooLong: "An effort can have at most 64 characters.",
};

export const modelSelectCopy = { search: "Search or enter a model" };

export const supervisorFieldsCopy = {
  harness: "Supervisor harness",
  harnessHint: {
    host: "Runs the supervisor on this host with the harness's own login and tools, like local runs. Only instance admins can ask it. The harness must serve usine tool sets.",
    container:
      "Runs the supervisor in a read-only container on the orchestrator, with the credential that the instance already uses. The harness must serve usine tool sets.",
  } satisfies Record<SupervisorPlacementKind, string>,
  model: "Supervisor model",
  effort: "Supervisor effort",
  /** The labels under a heading that already names the supervisor. */
  short: { harness: "Harness", model: "Model", effort: "Effort" },
  aboutHarness: "About the harness",
  harnessShortHint: {
    host: "Runs on this host with the harness's login and tools, like local runs. Only instance admins can ask it.",
    container: "Runs in a read-only container on this host. No extra credential.",
  } satisfies Record<SupervisorPlacementKind, string>,
  /** On the host, every turn has the harness's tools, so a harness that keeps its own has no note. */
  ownToolsShort: {
    host: null,
    container: "This harness keeps its own tools. The container limits what they reach.",
  } satisfies Record<SupervisorPlacementKind, string | null>,
  ownToolsEffect: {
    host: null,
    container: (reason: string) =>
      `The harness's own tools stay on, and the read-only container limits what they reach: ${reason}.`,
  } satisfies Record<SupervisorPlacementKind, ((reason: string) => string) | null>,
};

/** The names of the menu groups, their pages, and the breadcrumbs of those pages. */
export const navigationCopy = {
  instance: "Instance",
  loops: "Loops",
  access: "Access",
  history: "History",
  settings: "Settings",
  general: "General",
  supervisor: "Supervisor",
  agents: "Agents",
  workers: "Workers",
  plugins: "Plugins",
  newProject: "New project",
};

export const ruleCopy = {
  title: "Supervisor rules",
  today: (count: number) => `Event turns queued today (UTC) · ${count}`,
  hint: "New rules start paused. Clear Paused and save to start a rule with your current access.",
  paused: "Paused",
  inactive:
    "Inactive. The last member who saved this rule can no longer start a turn in its scope.",
  active: "Active",
  scope: "Scope",
  instance: "Instance",
  stream: "Stream",
  condition: "CEL condition",
  instruction: "Instruction",
  repos: "Repository names, separated by commas",
  tags: "Repository tags, separated by commas",
  cycles: "Maximum turns per item",
};
