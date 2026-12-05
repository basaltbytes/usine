import type { RepositoryName } from "@usine/core/repository";

export const taskNotFound = "Task not found";
export const taskNotFoundDescription = (repository: RepositoryName, number: string): string =>
  `#${number} is not among the newest items on the ${repository} board`;
export const backToBoard = "Back to the board";

export const loadingRuns = "Loading runs…";
export const retryRuns = "Could not load runs. Retry";

export const changesTitle = "Changes";
export const changesFor = (number: number) => `Changes for pull request #${number}`;
export const compareChanges = "Compare";
export const wholePullRequest = "Whole pull request";
export const attemptChangesLabel = (loop: string, number: number, head: string) =>
  `${loop} · attempt ${number} · ${head.slice(0, 7)}`;
export const loadingChanges = "Loading changes…";
export const changesFailed = "Could not load changes";
export const retryChanges = "Retry";
export const noChangedFiles = "No files changed in this comparison";
export const truncatedFiles =
  "GitHub limited this file list. Open the pull request on GitHub for the full list.";
export const noRecordedAttempts = "No attempt commits recorded for this pull request";
export const noNewAttemptCommits = "Attempts on this pull request pushed no new commits";
export const noRecordedHead = "Pull request base or head not recorded yet";
export const checksState = (state: string | null) =>
  `Checks: ${state === "SUCCESS" ? "passed" : state === "FAILURE" || state === "ERROR" ? "failed" : state === "PENDING" || state === "EXPECTED" ? "pending" : "unavailable"}`;
export const reviewState = (state: string | null) =>
  `Review: ${state === "APPROVED" ? "approved" : state === "CHANGES_REQUESTED" ? "changes requested" : state === "REVIEW_REQUIRED" ? "required" : "no decision"}`;

export const historyTitle = "History";
export const noRuns = "No runs yet";
export const noRunsHint = "A run opens when a loop's trigger matches one of the task's items";
const ordinal = (number: number) => {
  const tens = number % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][number % 10] ?? "th");
  return `${number}${suffix}`;
};
/** The heading of a stage of the History: its lane, and which pass it is from the second on. */
export const stageHeading = (name: string, pass: number) =>
  pass === 1 ? name : `${name} · ${ordinal(pass)} pass`;
export const commitsPushed = "Commits pushed by this run";
export const showDetails = "Details";
export const hideDetails = "Hide details";
export const openRunLabel = (loop: string) => `Open the ${loop} run`;
export const loadingRunEdit = "Loading the run's prompt";

export const resultTab = "Result";
export const filesTab = "Files";
export const issueTab = (number: number) => `Issue #${number}`;
export const noPullRequest = "No pull request yet";
export const noPullRequestHint = "The pull request's description appears here once a run opens one";
export const noDescription = "No description";
export const showAll = "Show all";
export const showLess = "Show less";
export const bodyTruncated = "The rest is on GitHub";
export const itemFailed = "Could not load the description";
