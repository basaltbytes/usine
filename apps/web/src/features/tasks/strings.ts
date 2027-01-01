import type { MergeMethod } from "@usine/core/merge";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import type { ItemEntryView } from "@usine/api/task";
import { timestampLabel } from "~/lib/strings";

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

export const walkthroughTab = "Walkthrough";
export const resultTab = "Result";
export const filesTab = "Files";
export const issueTab = (number: number) => `Issue #${number}`;
export const noPullRequest = "No pull request yet";
export const noPullRequestHint = "The pull request's description appears here once a run opens one";
export const noDescription = "No description";
export const showAll = "Show all";
export const showLess = "Show less";
export const bodyTruncated = "The rest is on GitHub";
export const commentsTitle = "Comments";
/** Stands for the author of an entry whose GitHub account was deleted. */
export const deletedAuthor = "Deleted account";
/** Names an entry of an item's thread, with the state of a review, such as `Review: approved`. */
export const entryLabel = ({ kind, state }: Pick<ItemEntryView, "kind" | "state">) =>
  kind === "review-comment"
    ? "Review comment"
    : kind === "review"
      ? `Review${state === undefined ? "" : `: ${state.toLowerCase().replaceAll("_", " ")}`}`
      : "Comment";
export const entriesOnGitHub = (count: number) =>
  count === 1 ? "1 more comment is on GitHub" : `${count} more comments are on GitHub`;
export const itemFailed = "Could not load the description";

export const walkthroughLabel = "Walkthrough";
export const filesChanged = (count: number) =>
  count === 1 ? "1 file changed" : `${count} files changed`;
export const diffSizeLabel = (files: number, additions: number, deletions: number) =>
  `${filesChanged(files)}, ${additions} lines added, ${deletions} lines deleted`;
export const walkthroughOf = (commit: string | null, loop: string) =>
  commit === null ? loop : `${commit.slice(0, 7)} · ${loop}`;
export const loadingWalkthrough = "Loading the walkthrough…";
export const walkthroughFailed = "Could not load the walkthrough";
export const retryWalkthrough = "Retry";
export const staleWalkthrough = "This walkthrough is behind the pull request";
export const staleWalkthroughDetail = (commit: string, head: string) =>
  `It describes ${commit.slice(0, 7)}; the pull request head is now ${head.slice(0, 7)}.`;
export const walkthroughRemoved = "This walkthrough was removed";
export const walkthroughRemovedDetail = (prunedAt: string) =>
  `Output retention removed its content on ${timestampLabel(prunedAt)}, after its issue or pull request closed.`;

export const outputsTitle = "Outputs";
export const outputSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
export const downloadOutput = "Download JSON";
export const downloadOutputLabel = (name: string) => `Download ${name} as JSON`;
export const outputRemoved = (prunedAt: string) => `Removed ${timestampLabel(prunedAt)}`;

export const mergeLabel = (number: number, several: boolean) =>
  several ? `Merge #${number}` : "Merge";
export const mergeChecking = "Checking the pull request…";
export const mergeCheckFailed = "Could not check the pull request";
export const mergeCheckAgain = "Check again";
export const mergeNoHead = "Head not recorded yet";
export const merging = (number: number) => `Merging #${number}…`;
export const mergeFailed = "Could not merge the pull request";
export const mergeCommand = (number: number) => `Merge pull request #${number}`;
export const mergeConfirmTitle = (number: number) => `${mergeCommand(number)}?`;
const mergeMethodPhrase = {
  merge: "with a merge commit",
  squash: "squashed into one commit",
  rebase: "rebased onto the base branch",
} as const satisfies Record<MergeMethod, string>;
export const mergeConfirmDescription = (
  number: number,
  title: string,
  method: MergeMethod,
  head: CommitSha,
) => `#${number} ${title} at ${head.slice(0, 7)}, ${mergeMethodPhrase[method]}.`;
export const mergeBranchDeleted =
  "usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request.";
export const mergeConfirm = "Merge";
/** Why the confirmation closed: the head moved while it was open. */
export const mergeHeadMovedWhileConfirming = (head: CommitSha) =>
  `Head moved to ${head.slice(0, 7)} while you confirmed`;
export const mergeHeadMovedDetail =
  "The pull request's head moved while the confirmation was open. Read the new commits before you merge.";
/** Why the confirmation closed: a new check named another method while it was open. */
export const mergeMethodChangedWhileConfirming = (method: MergeMethod) =>
  `Merge method changed to ${method} while you confirmed`;
export const mergeMethodChangedDetail =
  "The merge method changed while the confirmation was open. Confirm the new method before you merge.";
export const mergeCancel = "Cancel";
const mergeMethodWord = {
  merge: "a merge commit",
  squash: "squash",
  rebase: "rebase",
} as const satisfies Record<MergeMethod, string>;
export const mergedTitle = "Merged";
/** The words between the pull request and the head in a merge's history line. */
export const mergedWith = (method: MergeMethod) => `with ${mergeMethodWord[method]} at`;
export const mergedBy = (actor: string) => `by ${actor}`;
export const mergedHead = "Merged head";

export const openedByRun = (id: string) => `Opened by run ${id}`;
