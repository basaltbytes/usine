import type { SupervisorPlacementKind } from "@usine/agents/harness";

/** The empty choice of a choice field. */
export const chooseLabel = "Choose…";

export const supervisorFieldsCopy = {
  harness: "Supervisor harness",
  harnessHint: {
    host: "Runs the supervisor on this host with the harness's own login and tools, like local runs. The harness must serve usine tool sets.",
    container:
      "Runs the supervisor in a read-only container on the orchestrator, with the credential that the instance already uses. The harness must serve usine tool sets.",
  } satisfies Record<SupervisorPlacementKind, string>,
  model: "Supervisor model",
  effort: "Supervisor effort",
  /** The labels under a heading that already names the supervisor. */
  short: { harness: "Harness", model: "Model", effort: "Effort" },
  aboutHarness: "About the harness",
  harnessShortHint: {
    host: "Runs on this host with the harness's login and tools, like local runs. No extra credential.",
    container: "Runs in a read-only container on this host. No extra credential.",
  } satisfies Record<SupervisorPlacementKind, string>,
  ownToolsShort: {
    host: "This harness keeps its own tools. Its read-only mode limits them for members who aren't instance admins.",
    container: "This harness keeps its own tools. The container limits what they reach.",
  } satisfies Record<SupervisorPlacementKind, string>,
  ownToolsEffect: {
    host: (reason: string) =>
      `The harness's own tools stay on, and its read-only mode keeps them from writing for members who aren't instance admins: ${reason}.`,
    container: (reason: string) =>
      `The harness's own tools stay on, and the read-only container limits what they reach: ${reason}.`,
  } satisfies Record<SupervisorPlacementKind, (reason: string) => string>,
};
