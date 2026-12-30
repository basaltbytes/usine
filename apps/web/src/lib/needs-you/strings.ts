import type { NeedView, UnresponsiveWorkerNeed } from "@usine/api/needs";
import { DateTime } from "effect";
import { timestampLabel } from "~/lib/strings";
import { previewText } from "~/lib/runs/transcript/document/text";

/** Returns a sentence that the server built as Markdown, as plain text on one line. */
export const messageText = (message: string): string =>
  previewText(message).replaceAll(/\\([!-/:-@[-`{-~])/gu, "$1");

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
export const openConversationLabel = "Open conversation";
export const needSettingsLabel = "Settings";

export const attentionTitle = "Needs attention";
export const attentionEmpty = "Nothing needs attention";
export const attentionOverviewLink = "View all on Overview";
export const attentionBellLabel = (count: number) => `Needs attention (${count})`;

export const needKindLabel = {
  GitHubAccessNeed: "GitHub access",
  GitHubAccessCheckFailedNeed: "GitHub access check failed",
  GitHubTokenNeed: "GitHub token",
  CheckRunsWithheldNeed: "Check run not posted",
  PermissionRequestNeed: "Supervisor permission requests",
  UpgradeDrainNeed: "Upgrade waiting",
  ProviderCapacityNeed: "Provider at capacity",
  PoolLimitNeed: "Pool rate window",
  BackgroundWaitNeed: "Waiting for background work",
  ApprovalNeed: "Approval needed",
  CycleBudgetNeed: "Cycle budget exhausted",
  WorkerPreflightNeed: "Worker preflight failed",
  WorkerQuotaNeed: "Cloud quota reached",
  WorkerGatewayNeed: "Gateway upgrade needed",
  WorkerPausedNeed: "Worker paused",
  UnconfiguredWorkerNeed: "Unconfigured worker",
  UnresponsiveWorkerNeed: "Unresponsive worker",
  EffectExpansionFailureNeed: "Loop effects skipped",
  EffectFailureNeed: "Effect failed",
  RunFailureNeed: "Run failed",
  BoardProjectionNeed: "Board item unavailable",
  SourceFailureNeed: "Source failed",
  ConfigFileNeed: "Configuration file not loaded",
  UnconfirmedStopNeed: "Parent task not stopped",
  Unknown: "Other",
} satisfies Record<NeedView["_tag"], string>;

export const returnAnswerLabel = "Return the answer now";
export const needDetailsLabel = "Details";
/** Shows the whole notice of a need, with its sentence and buttons. */
export const needNoticeLabel = "Explanation";
export const needOpenItemLabel = "Open item";
export const needOpenRunLabel = "Open run";
export const needOpenFixRunLabel = "Open fix run";
export const needActionsLabel = (title: string) => `Actions for ${title}`;

/** Says when a capacity group is tried next, for example `Next try 14:05`. */
export const nextTryLabel = (at: string) => `Next try ${timestampLabel(at)}`;

/** Says when a pool's rate window resets, for example `Resets 14:05`. */
export const resetsLabel = (at: DateTime.Utc) =>
  `Resets ${at.pipe(DateTime.formatIso, timestampLabel)}`;

export const latestReviewLabel = "Latest review";
export const lineCount = (count: number) => count.toLocaleString("en");
/** Says how many times the added lines of a pull request grew, for example `3.2×`. */
export const growthFactorLabel = (factor: number) => `${factor.toFixed(1)}×`;
