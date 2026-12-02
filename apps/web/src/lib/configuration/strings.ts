/** The empty choice of a choice field. */
export const chooseLabel = "Choose…";

export const supervisorFieldsCopy = {
  harness: "Supervisor harness",
  harnessHint:
    "Runs the supervisor in a read-only container on the orchestrator, with the credential that the instance already uses. The harness must serve usine tool sets.",
  model: "Supervisor model",
  effort: "Supervisor effort",
  /** The labels under a heading that already names the supervisor. */
  short: { harness: "Harness", model: "Model", effort: "Effort" },
  aboutHarness: "About the harness",
  harnessShortHint:
    "Runs in a read-only container on this host, with the credential the instance already uses.",
  ownToolsEffect: (reason: string) =>
    `The harness's own tools stay on, and the read-only container limits what they reach: ${reason}.`,
};
