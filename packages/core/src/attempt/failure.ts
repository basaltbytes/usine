import { type Brand, Array as EffectArray, Effect, Option, Schema } from "effect";
import type { AttemptId } from "./id.ts";
import { IssueNumber } from "../issue.ts";
import { AgentName } from "../agent/agent.ts";
import { Harness, ModelId } from "../agent/brain.ts";
import { ChildSessionBudget, ChildSessionCount } from "../agent/session.ts";
import { RepositoryName } from "../repository.ts";

/** A push refused with HTTP 403 for the attempt's single-repository installation token. */
export class GitHubPushFailure extends Schema.TaggedError<
  GitHubPushFailure,
  Brand.Brand<"@usine/core/attempt/failure/GitHubPushFailure">
>("AttemptFailure/GitHubPushFailure")("GitHubPushFailure", {
  /** The managed repo whose installation token could not push. */
  repository: RepositoryName,
  /** The Git ref that the remote refused to update. */
  ref: Schema.NonEmptyString,
  /** The push diagnostic explaining the HTTP 403 refusal. */
  message: Schema.String,
}) {}

/**
 * An infrastructure failure outside the agent, such as an unreachable Worker or failed checkout.
 * The engine retries up to the attempt cap unless the attempt reported issues or its agent had
 * finished. An attempt that a restart ended before its agent started doesn't count toward the cap.
 * A CI wait that times out or ends with partly run CI also records it, and needs the operator: CI
 * settlement sets the attempt and run outcome directly, without the automatic retry.
 */
export class InfraFailure extends Schema.TaggedError<
  InfraFailure,
  Brand.Brand<"@usine/core/attempt/failure/InfraFailure">
>("AttemptFailure/InfraFailure")(
  "InfraFailure",
  Schema.Struct({
    /** The infrastructure failure diagnostic shown to the operator. */
    message: Schema.String,
    /** The original infrastructure error, encoded for durable storage. */
    cause: Schema.Defect(),
    /** Issues that a new attempt could open twice, so only the operator can retry. */
    reportedIssues: IssueNumber.pipe(
      Schema.NonEmptyArray,
      Schema.OptionFromOptionalKey,
      Schema.withConstructorDefault(Effect.succeedNone),
    ),
    /**
     * Set if usine failed to verify the result of an agent that had finished, so a new attempt
     * would repeat finished work and only the operator can retry. Absent for any other failure.
     */
    agentFinished: Schema.optionalKey(Schema.Literal(true)),
    /**
     * Set if the agent's session ended as a success without its branch on origin. The engine
     * retries such a failure once in a run. Absent for any other failure, and never set together
     * with `agentFinished`.
     */
    branchUnpushed: Schema.optionalKey(Schema.Literal(true)),
    /**
     * Set if an orchestrator restart ended the attempt before its agent started. The engine always
     * retries such a failure and doesn't count the attempt toward the cap. Absent for any other
     * failure, and never set together with `reportedIssues`, `agentFinished`, or `branchUnpushed`,
     * which only an agent that started can cause.
     */
    cutBeforeAgentStarted: Schema.optionalKey(Schema.Literal(true)),
    /**
     * Set if CI didn't finish because GitHub canceled it, which isn't the agent's failure. Absent
     * for any other failure, and never set together with `agentFinished`, `branchUnpushed`, or
     * `cutBeforeAgentStarted`, because a CI wait starts only after usine verified the pushed commit.
     */
    ciCanceled: Schema.optionalKey(Schema.Literal(true)),
  }).check(
    Schema.makeFilter(
      ({ agentFinished, branchUnpushed }) => agentFinished !== true || branchUnpushed !== true,
      { message: "Expected agentFinished or branchUnpushed, not both" },
    ),
    Schema.makeFilter(
      ({ agentFinished, branchUnpushed, cutBeforeAgentStarted, reportedIssues }) =>
        cutBeforeAgentStarted !== true ||
        (agentFinished !== true && branchUnpushed !== true && Option.isNone(reportedIssues)),
      {
        message:
          "Expected cutBeforeAgentStarted without reportedIssues, agentFinished, or branchUnpushed",
      },
    ),
    Schema.makeFilter(
      ({ agentFinished, branchUnpushed, ciCanceled, cutBeforeAgentStarted }) =>
        ciCanceled !== true ||
        (agentFinished !== true && branchUnpushed !== true && cutBeforeAgentStarted !== true),
      {
        message:
          "Expected ciCanceled without agentFinished, branchUnpushed, or cutBeforeAgentStarted",
      },
    ),
  ),
) {}

/** A programmer defect caught at the durable execution boundary; not retried automatically. */
export class DefectFailure extends Schema.TaggedError<
  DefectFailure,
  Brand.Brand<"@usine/core/attempt/failure/DefectFailure">
>("AttemptFailure/DefectFailure")("DefectFailure", {
  /** The diagnostic describing the programming defect. */
  message: Schema.String,
  /** The original defect preserved at the durable execution boundary. */
  cause: Schema.Defect(),
}) {}

/** A temporary refusal because the model provider has no capacity or the usage limit is reached. */
export class ProviderCapacityFailure extends Schema.TaggedError<
  ProviderCapacityFailure,
  Brand.Brand<"@usine/core/attempt/failure/ProviderCapacityFailure">
>("AttemptFailure/ProviderCapacityFailure")("ProviderCapacityFailure", {
  /** The provider's temporary capacity refusal used in the retry notice. */
  message: Schema.NonEmptyString,
  /** The time the provider's usage limit resets, or `None` if the provider didn't report one. */
  resetsAt: Schema.OptionFromOptionalKey(Schema.DateTimeUtcFromString).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/** A task failure reported by the agent; not retried automatically. */
export class AgentFailure extends Schema.TaggedError<
  AgentFailure,
  Brand.Brand<"@usine/core/attempt/failure/AgentFailure">
>("AttemptFailure/AgentFailure")("AgentFailure", {
  /** The agent's explanation of why it could not complete the task. */
  message: Schema.String,
}) {}

/**
 * A model that the Agent's harness doesn't offer. Every Attempt with the same Agent definition fails the same way, so the engine doesn't
 * retry it, and the Loop opens no new Run for the Item until the Agent definition changes.
 */
export class ConfigurationFailure extends Schema.TaggedError<
  ConfigurationFailure,
  Brand.Brand<"@usine/core/attempt/failure/ConfigurationFailure">
>("AttemptFailure/ConfigurationFailure")("ConfigurationFailure", {
  /** The Agent whose definition the operator edits. */
  agent: AgentName,
  harness: Harness,
  /** The model that the Agent's brain requested. */
  model: ModelId,
  /** The harness's explanation, such as the models it offers. */
  message: Schema.NonEmptyString,
}) {}

/**
 * CI passed, but the CI wait lacked the label changes of a Loop, because the operator changed the
 * Loop's configuration or upgraded usine while the wait was open. The Agent did nothing wrong; the
 * operator applies the labels.
 */
export class MissingLabelsFailure extends Schema.TaggedError<
  MissingLabelsFailure,
  Brand.Brand<"@usine/core/attempt/failure/MissingLabelsFailure">
>("AttemptFailure/MissingLabelsFailure")("MissingLabelsFailure", {
  /** An operator-facing explanation of which label changes usine didn't apply, and where. */
  message: Schema.NonEmptyString,
}) {}

/**
 * A blocker the agent can't resolve, described in `message` with the remaining work. The Loop
 * opens no new Run for the Item until the operator retries or resolves the Run, or the Item
 * changes.
 */
export class BlockedFailure extends Schema.TaggedError<
  BlockedFailure,
  Brand.Brand<"@usine/core/attempt/failure/BlockedFailure">
>("AttemptFailure/BlockedFailure")("BlockedFailure", {
  /** The exact blocker and the work that remains incomplete. */
  message: Schema.NonEmptyString,
}) {}

/**
 * A question that needs an operator decision. The Loop opens no new Run for the Item until the
 * operator answers or the Item changes.
 */
export class QuestionFailure extends Schema.TaggedError<
  QuestionFailure,
  Brand.Brand<"@usine/core/attempt/failure/QuestionFailure">
>("AttemptFailure/QuestionFailure")("QuestionFailure", {
  /** The decision the operator must make before work can continue. */
  question: Schema.NonEmptyString,
}) {}

/** The runaway guard limit that was exceeded. */
export const RunawayCeiling = Schema.Literals(["wall-clock", "tokens"]);
export type RunawayCeiling = typeof RunawayCeiling.Type;

/** A stop by the runaway guard after the Attempt exceeded `ceiling`; not retried automatically. */
export class RunawayFailure extends Schema.TaggedError<
  RunawayFailure,
  Brand.Brand<"@usine/core/attempt/failure/RunawayFailure">
>("AttemptFailure/RunawayFailure")("RunawayFailure", {
  /** The wall-clock or token limit that stopped the attempt. */
  ceiling: RunawayCeiling,
}) {}

/** A parent request for more child sessions than `maxChildren`; not retried automatically. */
export class ChildSessionBudgetFailure extends Schema.TaggedError<
  ChildSessionBudgetFailure,
  Brand.Brand<"@usine/core/attempt/failure/ChildSessionBudgetFailure">
>("AttemptFailure/ChildSessionBudgetFailure")("ChildSessionBudgetFailure", {
  /** The maximum child sessions allowed for the attempt, including sequential starts. */
  maxChildren: ChildSessionBudget,
  /** The count including the child request that exceeded the budget. */
  attemptedChildren: ChildSessionCount,
}) {}

/** The recorded reasons an attempt can fail, including failures that require an operator decision. */
export const AttemptFailure = Schema.Union([
  GitHubPushFailure,
  InfraFailure,
  ProviderCapacityFailure,
  DefectFailure,
  AgentFailure,
  ConfigurationFailure,
  MissingLabelsFailure,
  BlockedFailure,
  QuestionFailure,
  RunawayFailure,
  ChildSessionBudgetFailure,
]);
export type AttemptFailure = typeof AttemptFailure.Type;

/** Returns whether infrastructure or provider capacity permits an automatic retry; the attempt cap also applies. */
export const isAutoRetryableFailure = (failure: AttemptFailure): boolean =>
  failure._tag === "ProviderCapacityFailure" ||
  (failure._tag === "InfraFailure" &&
    Option.isNone(failure.reportedIssues) &&
    failure.agentFinished !== true);

/** Returns whether the agent's session ended as a success without its branch on origin. */
export const isBranchUnpushed = (
  failure: AttemptFailure,
): failure is InfraFailure & { readonly branchUnpushed: true } => "branchUnpushed" in failure;

/** Returns whether an orchestrator restart ended the attempt before its agent started. */
export const isCutBeforeAgentStarted = (failure: AttemptFailure): boolean =>
  "cutBeforeAgentStarted" in failure;

/** Adds the reported `issues` to a failure message, or returns it unchanged if there are none. */
export const messageAfterIssues = (message: string, issues: ReadonlyArray<IssueNumber>): string => {
  if (issues.length === 0) return message;
  const reason = /[.?!]$/u.test(message) ? message : `${message}.`;
  return `${reason} The attempt reported ${issues.map((number) => `#${number}`).join(", ")}. Check those issues on GitHub before retrying to avoid duplicates.`;
};

/** A new attempt could open the reported issues a second time. */
export const failureAfterIssues = Effect.fn("Attempt.failureAfterIssues")(function* (
  attemptId: AttemptId,
  failure: AttemptFailure,
  issues: ReadonlyArray<IssueNumber>,
): Effect.fn.Return<AttemptFailure> {
  yield* Effect.annotateCurrentSpan({ attemptId });
  if (!EffectArray.isReadonlyArrayNonEmpty(issues)) return failure;
  const retryable = isAutoRetryableFailure(failure);
  const lacksIssues = failure._tag === "InfraFailure" && Option.isNone(failure.reportedIssues);
  if (!retryable && !lacksIssues && failure._tag !== "AgentFailure") return failure;

  if (retryable) {
    const fields = { attemptId, errorTag: failure._tag, message: failure.message, issues };
    yield* Effect.logInfo(
      "Skipping automatic retry because the attempt reported issues",
      failure._tag === "InfraFailure" ? { ...fields, cause: failure.cause } : fields,
    );
  }
  const message = messageAfterIssues(failure.message, issues);
  return failure._tag === "InfraFailure"
    ? InfraFailure.make({
        message,
        cause: failure.cause,
        reportedIssues: Option.some(issues),
        ...(failure.agentFinished === true && { agentFinished: true }),
        ...(isBranchUnpushed(failure) && { branchUnpushed: true }),
      })
    : AgentFailure.make({ message });
});
