import type { RunView } from "@usine/api/run";
import { openedTitle } from "~/lib/runs/strings";
import { timestampLabel } from "~/lib/strings";

/** Returns the tooltip for the time on a Board card's Run line, with the start time and what it marks. */
export const runLineTimeTitle = (state: RunView["state"], since: string): string => {
  if (state._tag === "Running") return `Running since ${timestampLabel(since)}`;
  if (state._tag === "Failed") return `Failed at ${timestampLabel(since)}`;
  return openedTitle(since);
};

export const cardConflictLabel = "Conflicts with base";

export const cardAttentionLabel = "Needs attention";

export const proposedLanesHint =
  "Proposed lanes are read-only. Add lanes with labels in the project's Settings to enable moves.";

export const runHistoryLoading = "Loading runs…";
export const runHistoryFailed = "Could not load runs. Retry";

export const newIssueLabel = "New issue";
export const issueDescription =
  "Publish an issue on GitHub. A lane adds its labels and can start matching loops.";
export const issueTitleLabel = "Title";
export const issueBodyLabel = "Body";
export const issueLaneLabel = "Destination lane";
export const publishIssueLabel = "Create issue";
export const publishingIssueLabel = "Creating issue…";
export const cancelIssueLabel = "Cancel";
