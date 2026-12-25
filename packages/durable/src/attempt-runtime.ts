import { ChildRequest } from "@usine/agents/runtime";
import { issueLabel, reportedIssues } from "@usine/core/loop";
import { ChildHost } from "@usine/agents/child-host";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AttemptId } from "@usine/core/attempt";
import { AgentFailure, AttemptFailure } from "@usine/core/attempt/failure";
import type { Harvest, UnverifiedIssue } from "@usine/core/step/harvest";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import type { StepOutput } from "@usine/core/step/output";
import { GatewayCredentialKind, MachineId, WorkerName } from "@usine/core/worker";
import { type Brand, Context, type Duration, Effect, type Option, Result, Schema } from "effect";

/** The persisted part of an Attempt's request, without server handlers, host details, or credentials. */
export class StoredRequest extends Schema.Class<
  StoredRequest,
  Brand.Brand<"@usine/durable/attempt-runtime/StoredRequest">
>("@usine/durable/StoredRequest")({
  spec: AttemptChannel.RunSpec,
  worker: WorkerName,
  /** The absolute path of the Attempt's worktree on the Worker's machine. */
  cwd: Schema.NonEmptyString,
}) {}

export class AttemptRequest extends Schema.Class<
  AttemptRequest,
  Brand.Brand<"@usine/durable/attempt-runtime/AttemptRequest">
>("@usine/durable/AttemptRequest")({
  ...StoredRequest.fields,
  hostTools: ChildRequest.fields.hostTools,
  host: ChildHost,
  /**
   * The provider's ID of the machine that a provisioned Worker created for the Attempt, or `None`
   * on other Workers.
   */
  machine: Schema.Option(MachineId),
  /**
   * The environment variables passed to the children: the Worker's allowlisted variables plus the
   * Attempt's credential configuration.
   */
  environment: Schema.Record(Schema.String, Schema.String),
  /**
   * Returns the credential kind that the Worker's Gateway injects, or `None` if the
   * Worker has no Gateway or the harness uses its own login.
   */
  gatewayCredential: Schema.declare(
    (u): u is Effect.Effect<Option.Option<GatewayCredentialKind>> => Effect.isEffect(u),
    { expected: "an Effect that reads the gateway's credential kind" },
  ),
}) {}

/** The Attempt's final report, without the harvested commits, pull requests, and comments. */
export class AttemptReport extends Schema.Class<
  AttemptReport,
  Brand.Brand<"@usine/durable/attempt-runtime/AttemptReport">
>("@usine/durable/AttemptReport")({
  message: Schema.NonEmptyString,
  /**
   * Whether the report replies to an operator message or steer with no work after it: the child
   * started no tool call after it read the input. Decodes as `false` for older reports.
   */
  answeredOperator: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
}) {}

const issueChecks = {
  Malformed: "the marker must contain a positive issue number",
  NotFound: "GitHub found no such issue in the work repository",
  IsPullRequest: "this number belongs to a pull request",
  OtherAuthor: "another GitHub account created this issue",
  OutsideWindows:
    "the creation time falls outside this run's attempts or overlaps another run by the same agent on this item",
  ReadFailed: "usine couldn't read GitHub",
} satisfies Record<UnverifiedIssue["check"], string>;

const issueFailure = (report: AttemptReport, failures: ReadonlyArray<UnverifiedIssue>) => {
  if (failures.some(({ check }) => check === "ReadFailed")) {
    const announced = reportedIssues(report.message).map(issueLabel).join(", ");
    return `usine couldn't read GitHub to verify the issues this report names: ${announced}. Check on GitHub whether they exist before you run the attempt again, because a new attempt can open them a second time.`;
  }
  return failures
    .map(
      (failure) =>
        `Could not verify ${failure.check === "Malformed" ? failure.line : `#${failure.number}`} because ${issueChecks[failure.check]}.`,
    )
    .join(" ");
};

/** Fails without an automatic retry for unverified issues or an operator reply without work. */
export const harvestedResult = (
  report: AttemptReport,
  { facts, unverifiedHandoff, unverifiedIssues }: Harvest,
  outputs: ReadonlyArray<StepOutput> = [],
): Result.Result<StepCompletion, AgentFailure> =>
  unverifiedIssues.length > 0
    ? Result.fail(AgentFailure.make({ message: issueFailure(report, unverifiedIssues) }))
    : report.answeredOperator && facts.length === 0 && outputs.length === 0
      ? Result.fail(
          AgentFailure.make({
            message: `The attempt ended with an answer to the operator and produced no commit, pull request, comment, or step output. Answer: ${report.message}`,
          }),
        )
      : Result.succeed(
          StepCompletion.fromResult(
            StepResult.make({ message: report.message, facts, unverifiedHandoff }),
            outputs,
          ),
        );

/**
 * What harvesting the checkout of a successful report gave: the harvested result, or the failure
 * that the Attempt ends with instead.
 */
export const HarvestedOutcome = Schema.Union([StepCompletion, AttemptFailure]);
export type HarvestedOutcome = typeof HarvestedOutcome.Type;

/** A successful report with no stored harvested outcome. */
export class ReportRecorded extends Schema.TaggedClass<
  ReportRecorded,
  Brand.Brand<"@usine/durable/attempt-runtime/ReportRecorded">
>("@usine/durable/ReportRecorded")("ReportRecorded", {
  report: AttemptReport,
}) {}

/** A harvested result stored with `recordResult`. */
export class ResultRecorded extends Schema.TaggedClass<
  ResultRecorded,
  Brand.Brand<"@usine/durable/attempt-runtime/ResultRecorded">
>("@usine/durable/ResultRecorded")("ResultRecorded", {
  result: StepCompletion,
}) {}

/** A failure that `execute` returned, or one stored with `recordResult`. */
export class FailureRecorded extends Schema.TaggedClass<
  FailureRecorded,
  Brand.Brand<"@usine/durable/attempt-runtime/FailureRecorded">
>("@usine/durable/FailureRecorded")("FailureRecorded", {
  /** The failure that `execute` returned or `recordResult` stored. */
  failure: AttemptFailure,
}) {}

/** The stored state of an Attempt whose terminal envelope was relayed. */
export const FinishedAttempt = Schema.Union([ReportRecorded, ResultRecorded, FailureRecorded]);
export type FinishedAttempt = typeof FinishedAttempt.Type;

/** Returns the final state of an Attempt whose harvested `outcome` is stored. */
export const finishedWith = (outcome: HarvestedOutcome): FinishedAttempt =>
  Schema.is(StepCompletion)(outcome)
    ? ResultRecorded.make({ result: outcome })
    : FailureRecorded.make({ failure: outcome });

/**
 * Runs each Attempt's children and records the Attempt's state so that an `execute` call after an
 * orchestrator restart resumes it. `execute` is idempotent per Attempt ID.
 */
export class AttemptRuntime extends Context.Service<
  AttemptRuntime,
  {
    /**
     * Starts or reattaches the Attempt, appends its activity to `io`, and returns its report.
     */
    readonly execute: (
      request: AttemptRequest,
      io: AttemptChannel.Sink,
    ) => Effect.Effect<AttemptReport, AttemptFailure>;
    /**
     * Whether the Attempt is open in storage: true until `execute` relays the terminal envelope,
     * and false for a canceled or settled Attempt or one that storage doesn't have.
     */
    readonly isLive: (attemptId: AttemptId) => Effect.Effect<boolean, AttemptFailure>;
    /**
     * Returns the Attempt's final state after `execute` relays the terminal envelope. Returns
     * `None` while the Attempt runs, after `cancel`, or if storage doesn't have the Attempt.
     */
    readonly finished: (
      attemptId: AttemptId,
    ) => Effect.Effect<Option.Option<FinishedAttempt>, AttemptFailure>;
    /**
     * Stores the harvested outcome of a successful report. `finished` then returns a result as
     * `ResultRecorded` and a failure as `FailureRecorded`.
     */
    readonly recordResult: (
      attemptId: AttemptId,
      result: HarvestedOutcome,
    ) => Effect.Effect<void, AttemptFailure>;
    /**
     * Stores the runaway guard's unsupervised time so a reattached guard resumes from it (#178).
     * Ignores a value shorter than the stored one.
     */
    readonly recordUnsupervised: (
      attemptId: AttemptId,
      unsupervised: Duration.Duration,
    ) => Effect.Effect<void, AttemptFailure>;
    /** Returns the time stored by `recordUnsupervised`, or `None` if none was stored. */
    readonly unsupervised: (
      attemptId: AttemptId,
    ) => Effect.Effect<Option.Option<Duration.Duration>, AttemptFailure>;
    /** Returns the request the Attempt started with, or `None` if storage doesn't have it. */
    readonly request: (
      attemptId: AttemptId,
    ) => Effect.Effect<Option.Option<StoredRequest>, AttemptFailure>;
    /**
     * Applies an operator intervention to the Attempt's coordinator or a child and records it in the
     * Attempt's sink, so the sink's `append` must not wait on this call. Fails if no `execute` call
     * in this process is relaying the Attempt.
     */
    readonly intervene: (
      attemptId: AttemptId,
      intervention: AttemptChannel.Intervention,
    ) => Effect.Effect<void, AttemptFailure>;
    /**
     * Completes when an `execute` call in this process is relaying the Attempt. Never fails or
     * times out, so callers must bound it.
     */
    readonly attached: (attemptId: AttemptId) => Effect.Effect<void>;
    /** Aborts the children and ends the pending `execute` call. */
    readonly cancel: (attemptId: AttemptId) => Effect.Effect<void, AttemptFailure>;
    /**
     * Marks an attempt as no longer live after its caller confirms cancellation and stops
     * relaying it. Preserves the Attempt's outcome and terminal delivery state. Idempotent.
     */
    readonly settle: (attemptId: AttemptId) => Effect.Effect<void, AttemptFailure>;
    /**
     * Appends a Worker notice to the transcript. If the Attempt hasn't started, keeps only the
     * latest notice (and a preceding `WorkerUnresponsive`) until `Started`.
     */
    readonly notify: (
      attemptId: AttemptId,
      notice: AttemptChannel.WorkerNotice,
    ) => Effect.Effect<void>;
  }
>()("@usine/durable/attempt-runtime/AttemptRuntime") {}
