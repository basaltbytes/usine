import type { MergeRefusal } from "@usine/core/merge";
import {
  Message,
  MessageCode,
  type MessageEntry,
  messageNamespaces,
  type RenderedMessage,
  renderMessageResult,
} from "@usine/core/message";
import { Match, Result, Schema } from "effect";
import {
  type ApiErrorClass,
  type ApiErrorCode,
  type ApiErrorData,
  MergeAttemptRunning,
  MergeChecksFailed,
  MergeChecksMissing,
  MergeChecksPending,
  MergeConflict,
  MergeDraftPullRequest,
  MergeHeadMoved,
  MergeMethodChanged,
  MergeMethodNotAllowedRefusal,
  MergeNoMethod,
  MergePullRequestNotOpen,
  MergeReleasePullRequest,
  MergeabilityUnknown,
} from "../errors/errors.ts";
import { type AccessProblemCode, accessProblemData, accessProblemEntries } from "./access.ts";
import { type AppPageCode, appPageData, appPageEntries } from "./app.ts";
import {
  type ConversationNoticeCode,
  conversationNoticeData,
  conversationNoticeEntries,
} from "./conversations.ts";
import { errorEntries } from "./errors.ts";
import { type NeedCode, needData, needEntries } from "./needs.ts";
import { type OperationMessageCode, operationData, operationEntries } from "./operations.ts";
import { type ReasonCode, reasonData, reasonEntries } from "./reasons.ts";
import { type RunStateCode, runStateData, runStateEntries } from "./run-states.ts";
import { type WarningCode, warningData, warningEntries } from "./warnings.ts";

export {
  type AccessProblemCode,
  accessProblemData,
  type AccessProblemMessage,
  accessProblemMessage,
} from "./access.ts";
export { type NeedCode, needData, RunFailureData } from "./needs.ts";
export {
  type CoreOperationName,
  coreOperationNames,
  type OperationMessageCode,
  operationData,
} from "./operations.ts";
export { type ReasonCode, reasonData } from "./reasons.ts";

/**
 * Every code that the core emits: the API errors, which include `access.denied` and the `merge.*`
 * refusals, the notices of the core's needs and of GitHub access problems, the failures that the
 * core reports about plugins, the reasons of refused `can` entries, the outcome and the labels of
 * the core's operations, the labels of the run states, the warnings of the configuration view, the
 * notices of conversations, and the server's authorization pages.
 */
export type CoreMessageCode =
  | ApiErrorCode
  | NeedCode
  | AccessProblemCode
  | ReasonCode
  | OperationMessageCode
  | RunStateCode
  | WarningCode
  | ConversationNoticeCode
  | AppPageCode;

/** The decoded data of the core's code `Code`. */
export type CoreMessageData<Code extends CoreMessageCode> = Code extends ApiErrorCode
  ? ApiErrorData<Code>
  : Code extends NeedCode
    ? (typeof needData)[Code]["Type"]
    : Code extends AccessProblemCode
      ? (typeof accessProblemData)[Code]["Type"]
      : Code extends ReasonCode
        ? (typeof reasonData)[Code]["Type"]
        : Code extends OperationMessageCode
          ? (typeof operationData)[Code]["Type"]
          : Code extends RunStateCode
            ? (typeof runStateData)[Code]["Type"]
            : Code extends WarningCode
              ? (typeof warningData)[Code]["Type"]
              : Code extends ConversationNoticeCode
                ? (typeof conversationNoticeData)[Code]["Type"]
                : Code extends AppPageCode
                  ? (typeof appPageData)[Code]["Type"]
                  : never;

/** The entry of each core code, whose data is the code's. */
export type CoreCatalog = {
  readonly [Code in CoreMessageCode]: MessageEntry<CoreMessageData<Code>>;
};

/**
 * The core's message catalog: for each code, the schema of its data, its English sentence as an
 * ICU MessageFormat pattern, and the title of a code that a notice uses.
 */
export const catalog: CoreCatalog = {
  ...errorEntries,
  ...needEntries,
  ...accessProblemEntries,
  ...reasonEntries,
  ...appPageEntries,
  ...operationEntries,
  ...runStateEntries,
  ...warningEntries,
  ...conversationNoticeEntries,
};

/** The catalog's entries, as a list. */
export const catalogEntries: ReadonlyArray<MessageEntry> = Object.values(catalog);

/**
 * The first segments of the core's codes, such as `run` and `code_host`. The plugin registry
 * refuses a plugin whose name is one of them.
 */
export const coreNamespaces: ReadonlySet<string> = messageNamespaces(catalogEntries);

/** The core's message rendered from its data: the encoded data, the sentence, and the title. */
export interface RenderedCoreMessage extends RenderedMessage {
  readonly data: Schema.JsonObject;
}

/**
 * Builds the sentence, and the title when the entry has one, of the core's code `code` from its
 * data, and returns them with the encoded data. Dies when the data doesn't render: the catalog's
 * tests render every entry from data that its schema accepts.
 */
export const renderCore = <Code extends CoreMessageCode>(
  code: Code,
  data: CoreMessageData<Code>,
): RenderedCoreMessage => {
  const entry: MessageEntry<CoreMessageData<Code>> = catalog[code];
  return Result.getOrThrow(
    Result.flatMap(Schema.encodeResult(entry.data)(data), (encoded) =>
      // SAFETY: `encoded` is the data that `entry.data` encoded.
      Result.map(renderMessageResult(entry as MessageEntry, encoded), (rendered) => ({
        ...rendered,
        data: encoded,
      })),
    ),
  );
};

/**
 * Returns the message of the core's code `code` with `data`: the encoded data, and the sentence
 * that the code's catalog entry builds from it. A refused `can` entry gives it as its reason.
 */
export const coreMessage = <Code extends CoreMessageCode>(
  code: Code,
  data: CoreMessageData<Code>,
): Message => {
  const rendered = renderCore(code, data);
  return Message.make({
    code: MessageCode.make(code),
    data: rendered.data,
    message: rendered.message,
  });
};

/**
 * Returns the message of an API error value: its code, its encoded data, and the sentence that the
 * code's catalog entry builds from it. A core operation answers its typed endpoint's error with it.
 */
export const apiErrorMessage = <Code extends ApiErrorCode>(error: {
  readonly code: Code;
  readonly data: ApiErrorData<Code>;
}): Message =>
  // SAFETY: the data of an API error's code is the data of its catalog entry.
  coreMessage(error.code, error.data as CoreMessageData<Code>);

/**
 * Returns the API error `type` with `data`, and the sentence that the catalog entry of its code
 * builds from that data as its `message`.
 */
export const apiError = <Self, Code extends ApiErrorCode, Fields extends Schema.Struct.Fields>(
  type: ApiErrorClass<Self, Code, Fields>,
  data: Schema.Struct<Fields>["Type"],
): Self =>
  // SAFETY: the catalog's entry of `type.code` has the data schema of `type`, and `make` takes the
  // class's own fields, which the generic `Self` hides.
  type.make({
    code: type.code,
    data,
    message: renderCore(type.code, data as CoreMessageData<Code>).message,
  } as never);

/** Returns the API error of `refusal`, whose code is `merge.` and the refusal's name in snake case. */
export const mergeRefusalError = (refusal: MergeRefusal) =>
  Match.valueTags(refusal, {
    HeadMoved: ({ expected, actual }) => apiError(MergeHeadMoved, { expected, actual }),
    PullRequestNotOpen: ({ state }) => apiError(MergePullRequestNotOpen, { state }),
    DraftPullRequest: () => apiError(MergeDraftPullRequest, {}),
    ReleasePullRequest: ({ branch, pattern }) =>
      apiError(MergeReleasePullRequest, { branch, pattern }),
    MergeConflict: () => apiError(MergeConflict, {}),
    MergeabilityUnknown: () => apiError(MergeabilityUnknown, {}),
    ChecksMissing: () => apiError(MergeChecksMissing, {}),
    ChecksPending: () => apiError(MergeChecksPending, {}),
    ChecksFailed: () => apiError(MergeChecksFailed, {}),
    AttemptRunning: ({ runId, state }) => apiError(MergeAttemptRunning, { runId, state }),
    MergeMethodNotAllowed: ({ method }) => apiError(MergeMethodNotAllowedRefusal, { method }),
    NoMethod: () => apiError(MergeNoMethod, {}),
    MethodChanged: ({ expected, actual }) => apiError(MergeMethodChanged, { expected, actual }),
  });

/**
 * Returns why usine refuses a merge as a message: the code, the data, and the sentence of the
 * refusal's API error, whose data fields are all strings.
 */
export const mergeRefusalReason = (refusal: MergeRefusal): Message => {
  const { code, data, message } = mergeRefusalError(refusal);
  return Message.make({ code: MessageCode.make(code), data, message });
};
