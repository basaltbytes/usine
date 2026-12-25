import type { ContextUsage } from "@usine/core/agent/session";
import type { SupervisorPlacementKind } from "@usine/core/agent";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, type TurnFailure } from "@usine/core/conversation";
import { DateTime, Option } from "effect";
import { timestampLabel, tokensLabel, usdLabel } from "~/lib/strings";
import type { Usage } from "./usage";

export const conversationsTitle = "Conversations";
export const newConversationLabel = "New conversation";
export const openConversationsLabel = "Ask the supervisor";
export const conversationUsageLabel = "Conversation usage";
export const conversationPanelLabel = "Conversations with the supervisor";
export const conversationListLabel = "Conversations";
export const backToListLabel = "Back to conversations";
export const allConversationsLabel = "Open conversations page";
export const loadingConversation = "Loading conversation…";
export const loadingConversations = "Loading conversations…";
export const conversationMissing = "Conversation not found";
export const conversationMissingDetail =
  "It was deleted, or your role bindings don't include its project.";
export const noConversationOpen = "No conversation open";
export const noConversationOpenDetail = "Select a conversation, or start a new one.";

/** The header button's name, with the unread count when there is one. */
export const openConversationsWithUnread = (unread: number) =>
  unread === 0 ? openConversationsLabel : `${openConversationsLabel}, ${unread} unread`;
export const unreadLabel = "Unread";
export const archivedLabel = "Archived";
export const allProjectsLabel = "All projects";
export const filterConversationsLabel = "Filter conversations";
export const clearFiltersLabel = "Clear filters";
export const openLabel = "Open";
export const copyLinkLabel = "Copy link";
export const linkCopied = "Link copied";
export const linkNotCopied = "Link not copied";
export const archiveLabel = "Archive";
export const unarchiveLabel = "Unarchive";
export const conversationActionsLabel = (title: string) => `Actions for ${title}`;
export const unreadCountLabel = (unread: number) => `${unread} unread`;

export const supervisorSpeaker = "Supervisor";
export const instanceScope = "Instance";

export const setupRequiredTitle = "Supervisor not set up";
export const notReadyTitle = "Message not sent";

export const readOnlyNote = (scope: string) =>
  `Read only. Posting needs operate access on ${scope}`;
export const signInToPost = "Read only. Posting needs a member sign-in";
export const noScopeToPost = "Read only. Posting needs operate access on a project";
const readOnlyNotice =
  "Answers come from read access to runs, tasks, and the source. A change runs only after a member allows it.";
const hostToolsNotice =
  "The supervisor runs on this host with the harness's login and tools, like local runs. A change through usine runs only after a member allows it.";

/** The notice of what the supervisor reads and changes where it runs; the container's while unknown. */
export const accessNotice = (placement: SupervisorPlacementKind | null) =>
  placement === "host" ? hostToolsNotice : readOnlyNotice;

export const scopeLabel = "Scope";
export const messageLabel = "Message";
export const messagePlaceholder = "Ask about runs, tasks, or the source";
export const followUpPlaceholder = "Ask a follow-up, queued after the running turn";
export const attachLabel = "Attach files";
export const removeAttachmentLabel = (name: string) => `Remove ${name}`;
export const downloadAttachmentLabel = (name: string) => `Download ${name}`;
export const attachmentLimit = `Attach up to ${MAX_ATTACHMENTS} files totaling ${MAX_ATTACHMENT_BYTES / 1024 ** 2} MiB or less per message.`;
export const sendLabel = "Send";
export const sendingLabel = "Sending…";
export const stopLabel = "Stop";
export const stoppingLabel = "Stopping…";
export const cancelTurnLabel = "Cancel turn";
export const confirmCancelLabel = "Confirm cancel";
export const keepQueuedLabel = "Keep queued";
export const cancelingTurnLabel = "Canceling…";

export const queuedLabel = "Queued";
export const waitingForComputerLabel = (computer: string) => `Waiting for ${computer} to connect`;
export const queuedBehindLabel = "Queued after the turn before it";
export const reasoningLabel = "Reasoning";
export const runningLabel = "Running";
export const canceledLabel = (by: string) => `Canceled by ${by}`;
export const failedLabel = "Failed";
export const failureReason = (failure: TurnFailure) => {
  switch (failure._tag) {
    case "Interrupted":
      return "The orchestrator restarted during the turn";
    case "TurnError":
      return failure.message;
    case "LimitReached":
      return Option.match(failure.resetsAt, {
        onNone: () => failure.message,
        onSome: (at) =>
          `${failure.message.replace(/\.$/u, "")}. Resets ${at.pipe(DateTime.formatIso, timestampLabel)}`,
      });
  }
};
export const unsentLabel = "Not sent";

export const emptyListTitle = "No conversations";
export const emptyListDescription =
  "A conversation asks the supervisor about runs, tasks, and the source, in the instance or one project. A change runs only after a member allows it.";
export const emptyConversation = "No messages yet";

export const outcomesSpeaker = "usine";
export const outcomesLabel = "Outcomes of permission requests";
export const permissionRequestLabel = (summary: string) => `Permission request: ${summary}`;
export const allowOnceLabel = "Allow once";
export const allowAlwaysLabel = (project: string) => `Allow always for ${project}`;
export const denyLabel = "Deny";
export const waitingAnswerLabel = "Waiting for an answer";
export const answerNeedsLabel = (permission: string, scope: string) =>
  `Answering needs ${permission} access on ${scope}`;
export const instanceSubject = "the instance";
export const allowedOnceLabel = (by: string) => `Allowed once by ${by}`;
export const allowedAlwaysLabel = (project: string, by: string) =>
  `Allowed always for ${project} by ${by}`;
export const coveredByGrantLabel = (by: string) => `Allowed by a standing grant from ${by}`;
export const deniedLabel = (by: string) => `Denied by ${by}`;
export const callRunningLabel = "Running";
export const callRanLabel = "Ran";
export const callFailedLabel = "Failed";
export const callInterruptedLabel = "Interrupted by a restart, outcome unknown";
export const argumentsLabel = "Arguments";
export const resultLabel = "Result";
export const noArgumentsLabel = "No arguments";

const count = new Intl.NumberFormat("en");

export const contextLabel = "Context";
export const contextDetail = ({ used, window }: ContextUsage) =>
  `${count.format(used)} of ${count.format(window)} tokens in the context window`;

const usageLabel = ({ tokens, costUsd }: Usage["lastTurn"], formatTokens = tokensLabel) => {
  const values = [];
  if (tokens !== undefined)
    values.push(`${formatTokens(tokens)} ${tokens === 1 ? "token" : "tokens"}`);
  if (costUsd !== undefined) values.push(usdLabel(costUsd));
  return values.join(" · ");
};

export const usageLabels = ({ total, lastTurn, breakdown }: Usage) => {
  const last = usageLabel(lastTurn);
  const detail = [`Conversation total: ${usageLabel(total, count.format)}`];
  if (breakdown !== undefined)
    detail.push(
      `Input: ${count.format(breakdown.input)}`,
      `Cache writes: ${count.format(breakdown.cacheWrite)}`,
      `Output: ${count.format(breakdown.output)}`,
      `Cache reads (excluded from total): ${count.format(breakdown.cachedInput)}`,
    );
  if (last !== "") detail.push(`Last turn: ${usageLabel(lastTurn, count.format)}`);
  return {
    total: usageLabel(total),
    lastTurn: last !== "" ? `Last turn: ${last}` : undefined,
    detail: detail.join("\n"),
  };
};
