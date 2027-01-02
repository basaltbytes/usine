import type { SupervisorPlacementKind } from "@usine/core/agent";

/** The empty choice of a choice field. */
export const chooseLabel = "Choose…";

/** The control that chooses one of the suggested values, or another. */
export const valueSelectCopy = {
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
    host: "Runs on this host with full harness tools. Instance admins only.",
    container: "Runs in a read-only container using instance credentials.",
  } satisfies Record<SupervisorPlacementKind, string>,
  model: "Supervisor model",
  effort: "Supervisor effort",
  /** The problems of a harness and a model that are empty when the form is saved. */
  choose: { harness: "Choose a harness.", model: "Choose a model." },
  /** The labels under a heading that already names the supervisor. */
  short: { harness: "Harness", model: "Model", effort: "Effort" },
  aboutHarness: "About the harness",
  harnessShortHint: {
    host: "Runs on this host with full harness tools. Instance admins only.",
    container: "Runs in a read-only container using instance credentials.",
  } satisfies Record<SupervisorPlacementKind, string>,
  /** On the host, every turn has the harness's tools, so a harness that keeps its own has no note. */
  ownToolsShort: {
    host: null,
    container: "Uses built-in harness tools, restricted by the read-only container.",
  } satisfies Record<SupervisorPlacementKind, string | null>,
  ownToolsEffect: {
    host: null,
    container: (reason: string) =>
      `Built-in harness tools stay enabled inside the read-only container: ${reason}.`,
  } satisfies Record<SupervisorPlacementKind, ((reason: string) => string) | null>,
};

/** The names of the menu groups, their pages, and the breadcrumbs of those pages. */
export const navigationCopy = {
  instance: "Instance",
  allTasks: "All tasks",
  board: "Board",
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
  hint: "New rules start paused. Uncheck Paused and save to enable.",
  paused: "Paused",
  inactive: "Inactive: the member who last saved this rule no longer has access.",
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
