import type { NeedView, UnresponsiveWorkerNeed } from "@usine/api/needs";
import type { NoticeSeverity } from "@usine/core/display";
import { DateTime } from "effect";
import { timestampLabel } from "~/lib/strings";
import { previewText } from "~/lib/runs/transcript/document/text";

/** Returns a sentence that the server built as Markdown, as plain text on one line. */
export const messageText = (message: string): string =>
  previewText(message).replaceAll(/\\([!-/:-@[-`{-~])/gu, "$1");

/** Names a notice's severity beside its icon, so that colour is never the only signal. */
export const severityLabel = {
  information: "Information",
  warning: "Warning",
  error: "Error",
} as const satisfies Record<NoticeSeverity, string>;

export const attentionActionLabel = { dismissNeed: "Dismiss", undoDismissNeed: "Undo" } as const;
export const attentionActionProgress = {
  dismissNeed: "Dismissing…",
  undoDismissNeed: "Undoing…",
} as const;
/** Says that a dismissal, or its undoing, is saved but the overview read after it failed. */
export const attentionOverviewUnread = {
  dismissNeed: (cause: string) =>
    `The dismissal is saved, but the overview couldn't be read: ${cause}`,
  undoDismissNeed: (cause: string) =>
    `The dismissal is undone, but the overview couldn't be read: ${cause}`,
} as const;
export const dismissedAttentionTitle = "Dismissed";

export const workerAttemptLabel = ({
  repository,
  loop,
  attemptNumber,
}: UnresponsiveWorkerNeed["attempts"][number]) =>
  `${repository} · ${loop} · attempt ${attemptNumber}`;

export const openWorkerLabel = "Open worker";
export const needSettingsLabel = "Settings";
/** Runs the GitHub access check again. */
export const checkAccess = "Check again";
export const checkingAccess = "Checking…";
/** Tells screen readers that a fix link opens a GitHub page or the guide in a new tab. */
export const opensInNewTab = "(opens in a new tab)";

export const attentionTitle = "Needs attention";
export const attentionEmpty = "Nothing needs attention";
export const attentionOverviewLink = "View all on Overview";
export const attentionBellLabel = (count: number) => `Needs attention (${count})`;

export const needKindLabel = {
  GitHubAccessNeed: "GitHub access",
  GitHubAccessCheckFailedNeed: "GitHub access check failed",
  GitHubTokenNeed: "GitHub token",
  WebhookSilenceNeed: "Webhook endpoint silent",
  CheckRunsWithheldNeed: "Check run not posted",
  UpgradeDrainNeed: "Upgrade waiting",
  ProviderCapacityNeed: "Provider at capacity",
  PoolLimitNeed: "Pool rate window",
  ApprovalNeed: "Approval needed",
  CycleBudgetNeed: "Cycle budget exhausted",
  WorkerPreflightNeed: "Worker preflight failed",
  WorkerQuotaNeed: "Cloud quota reached",
  WorkerGatewayNeed: "Gateway upgrade needed",
  WorkerPausedNeed: "Worker paused",
  UnconfiguredWorkerNeed: "Unconfigured worker",
  UnresponsiveWorkerNeed: "Unresponsive worker",
  RunFailureNeed: "Run failed",
  BoardProjectionNeed: "Board item unavailable",
  SourceFailureNeed: "Source failed",
  ConfigFileNeed: "Configuration file not loaded",
  UnconfirmedStopNeed: "Parent task not stopped",
} satisfies Record<NeedView["_tag"], string>;

/** Reports the CI fixes that a cycle budget reset replayed, for example `Replayed 2 CI fixes`. */
export const replayedCiFixes = (count: number) =>
  `Replayed ${count} CI ${count === 1 ? "fix" : "fixes"}`;

export const needDetailsLabel = "Details";
export const needOpenItemLabel = "Open item";
export const needOpenRunLabel = "Open run";
export const needOpenFixRunLabel = "Open fix run";
/** Explains the action that applies the completion labels of a CI wait that didn't finish. */
export const applyCiLabelsDescription =
  "After CI on the same head passes, apply the labels that the CI wait records and mark the failure resolved";
/** Introduces the loop's outcomes that the operator can pick for a report without one. */
export const pickOutcomeLabel = "Pick the outcome:";
/** Explains the action that closes a run with one of its loop's outcomes. */
export const pickOutcomeDescription = (outcome: string) =>
  `Apply the label changes of outcome ${outcome}, record it, and close the run as succeeded`;
export const needActionsLabel = (title: string) => `Actions for ${title}`;

/** Says when a capacity group is tried next, for example `Next try 14:05`. */
export const nextTryLabel = (at: string) => `Next try ${timestampLabel(at)}`;

/** Says when a pool's rate window resets, for example `Resets 14:05`. */
export const resetsLabel = (at: DateTime.Utc) =>
  `Resets ${at.pipe(DateTime.formatIso, timestampLabel)}`;
