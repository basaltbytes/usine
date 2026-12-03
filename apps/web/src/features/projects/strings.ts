import type { RunView } from "@usine/orchestrator/operator";
import { openedTitle } from "~/lib/runs/strings";
import { timestampLabel } from "~/lib/strings";

/** Returns the tooltip for the time on a Board card's Run line, with the start time and what it marks. */
export const runLineTimeTitle = (state: RunView["state"], since: string): string => {
  if (state === "Running") return `Running since ${timestampLabel(since)}`;
  if (state === "Failed") return `Failed at ${timestampLabel(since)}`;
  return openedTitle(since);
};

export const cardConflictLabel = "Conflicts with base";

export const cardAttentionLabel = "Needs attention";

export const proposedLanesHint =
  "This board has no lane map, so it shows a lane for each label that usine uses, and cards can't move.";
export const setUpLanes = "Set up lanes";

/** What each state lane of the standard map holds, by lane name. */
export const stateLaneSources: Readonly<Record<string, string>> = {
  Backlog: "Open issues with no lane label",
  Done: "Closed issues and closed or merged pull requests",
};

export const laneSetupCopy = {
  title: "Set up lanes",
  description:
    "Choose the GitHub label behind each lane. usine creates each chosen label that your repositories don't have. It never renames or deletes a label.",
  lanes: "Lanes",
  sourceLabel: (lane: string, standard: string, slots: number) =>
    slots === 1 ? `Label for ${lane}` : `Label for ${lane}: ${standard}`,
  create: (label: string) => `Create ${label}`,
  none: "None",
  existing: "Labels in your repositories",
  suggestedTitle: "Other labels that usine uses",
  suggestedHelp:
    "Your configuration declares these labels, or a loop checks or sets them. Keep a label to show it as its own lane.",
  keep: (label: string) => `Show a lane for ${label}`,
  loading: "Loading your repository labels…",
  configured: "This project already has a lane map.",
  openBoard: "Open the board",
  save: "Save lanes",
  saving: "Saving…",
  skip: "Skip",
  saveMessage: "Set up lanes",
  maintainRequired: "Setting up lanes needs maintain access to this project.",
  adminRequired: (labels: string) =>
    `Creating ${labels} needs an instance admin. Choose existing labels or None, or ask an admin to save these lanes.`,
};

export const runHistoryLoading = "Loading runs…";
export const runHistoryFailed = "Could not load runs. Retry";
