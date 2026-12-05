import { CheckRunName } from "@usine/core/check-run";
import { jsonKey } from "@usine/core/json-key";
import { CiHandoff, CiMissingLoopLabels, CiPolicy } from "@usine/core/ci";
import { Agent } from "@usine/core/agent";
import {
  CycleBudgetAsk,
  CycleGeneration,
  CycleLimit,
  DEFAULT_CYCLE_LIMIT,
} from "@usine/core/cycle-budget";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName, ApprovalRequirement, LoopPermissions } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { type Brand, Effect, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";

/** Revokes every event, or preserves CI fixes for an open PR's observed failing head. */
export type RevokeScope = "all" | { readonly openCiHead: CommitSha };

/** A matched Event with its Loop, Item, and Run settings. */
export class Submission extends Schema.Class<
  Submission,
  Brand.Brand<"@usine/engine/engine/submission/Submission">
>("@usine/engine/Submission")({
  /**
   * The trigger match and its dedup key, recorded before the engine decides whether to open a run.
   */
  event: Event,
  /** The item identity used to serialize runs of this loop and apply its cycle budget. */
  itemKey: ItemKey,
  /** The qualified loop identity for the match. */
  loop: LoopName,
  /** The name under which the run stores its agent action result. */
  step: StepName,
  /** Whether the run must wait for an operator approval before execution. */
  approval: ApprovalRequirement,
  /** The decision at event submission, or None for older events. */
  approvalReason: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The name of the Board lane the Event's Item was in when the Event was submitted. `None` when
   * no lane had one of the Item's labels, for a schedule tick, and for older Events.
   */
  lane: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The failed head that caused a CI fix event, independent of label selection. */
  ciFailureHead: Schema.Option(CommitSha).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The label changes for a passed CI that a CI fix inherited from the source CI wait. */
  ciOnGreen: CiHandoff.fields.onGreen.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /**
   * The Loop whose label changes the source CI wait of a CI fix lacked, and why, or `None` when
   * `ciOnGreen` has them all and for an Event that no CI wait routed.
   */
  ciInheritedMissingLabels: Schema.Option(CiMissingLoopLabels).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The loop CI policy captured with this event. */
  ciPolicy: Schema.Option(CiPolicy).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The CI instructions generated from `ciPolicy` that end `task`. `None` without a CI
   * policy, and for Events recorded before the instructions were stored apart from the prompt.
   */
  ciInstructions: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The outcome list generated from the Loop's outcomes that ends `task`, before any CI
   * instructions. `None` when the Loop declares fewer than two outcomes and no CI policy, and for
   * older Events.
   */
  outcomeInstructions: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The name of the check run that usine posts on the head of the pull request that started the
   * Run, from the Loop at match time, or `None`.
   */
  check: Schema.Option(CheckRunName).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The repository access of the Run's Attempts, from the Loop at match time. */
  permissions: LoopPermissions.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("write" as const)),
    Schema.withConstructorDefault(Effect.succeed("write" as const)),
  ),
  /** The cycle limit; schedule triggers set `None`. */
  cycleLimit: Schema.Option(CycleLimit).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedSome(DEFAULT_CYCLE_LIMIT)),
    Schema.withConstructorDefault(Effect.succeedSome(DEFAULT_CYCLE_LIMIT)),
  ),
  /** The Item's cycle generation, read before fetching trigger input. */
  cycleGeneration: CycleGeneration.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(CycleGeneration.make(0))),
    Schema.withConstructorDefault(Effect.succeed(CycleGeneration.make(0))),
  ),
  /** The managed repo checked out for attempts of this run. */
  repository: RepositoryName,
  /** The repository revision to resolve when preparing an attempt checkout. */
  revision: RepositoryRevision,
  /**
   * The rendered loop task for the run, before any edit-and-retry amendment. It ends with
   * `outcomeInstructions` and then `ciInstructions` when they are recorded.
   */
  task: AttemptTask,
  /** The agent definition saved at match time for the run. */
  agent: Agent,
}) {}

// Older Runs used this Effect workflow execution ID; hashing the same input keeps Run IDs stable.
const RUN_ID_NAMESPACE = "@usine/engine/DurableRun";

/** Returns the Run ID for the Submission's Event: the first 16 bytes, in hex, of the SHA-256 of its namespaced dedup key. */
export const runIdFor = Effect.fn("Submission.runIdFor")(function* (submission: Submission) {
  const digests = yield* Digest.Digest;
  const digest = yield* digests.digest(
    Digest.sha256,
    new TextEncoder().encode(`${RUN_ID_NAMESPACE}-${submission.event.dedupKey}`),
  );
  return RunId.make(Hex.encode(digest.subarray(0, 16)));
});

/** Returns the dedup key of the CI fix Event for the failed `head` of the source Run. */
export const ciFixDedupKey = (sourceRunId: RunId, head: CommitSha): DedupKey =>
  DedupKey.make(jsonKey(["ci-failure", sourceRunId, head]));

/** Returns the prefix that every CI fix dedup key of the source Run starts with. */
export const ciFixDedupKeyPrefix = (sourceRunId: RunId): string =>
  `${jsonKey(["ci-failure", sourceRunId]).slice(0, -1)},`;

/**
 * Returns the Submission recorded when the Item returns to the state of an Event whose Run was
 * canceled. Its dedup key combines the original key and the reopening number, so the new Run
 * gets its own ID (#267).
 */
export const reopeningOf = (
  submission: Submission,
  original: DedupKey,
  reopening: number,
): Submission => {
  const dedupKey = DedupKey.make(jsonKey(["reopened", reopening, original]));
  return Submission.make({
    ...submission,
    event: Event.make({ ...submission.event, id: EventId.make(dedupKey), dedupKey }),
  });
};

/** A result for an Event that has a Run; submitting it again returns the same Run ID. */
export class Claimed extends Schema.TaggedClass<
  Claimed,
  Brand.Brand<"@usine/engine/engine/submission/Claimed">
>("@usine/engine/Claimed")("Claimed", {
  /** The recorded event associated with the run. */
  eventId: EventId,
  /** The opened or previously claimed run; repeated submissions return this same ID. */
  runId: RunId,
}) {}

/** A result for an Event that waits until a running Attempt on the same Item finishes. */
export class Queued extends Schema.TaggedClass<
  Queued,
  Brand.Brand<"@usine/engine/engine/submission/Queued">
>("@usine/engine/Queued")("Queued", {
  /** The recorded event waiting behind an active attempt on this loop and item. */
  eventId: EventId,
}) {}

export const IGNORED_REASONS = ["superseded", "revoked"] as const;

/**
 * Why an event cannot open a run: `superseded` means a newer event or cycle generation replaced
 * it; `revoked` means its item stopped matching.
 */
export const IgnoreReason = Schema.Literals(IGNORED_REASONS);

export type IgnoreReason = typeof IgnoreReason.Type;

/** A result for an Event that is recorded but can't open a Run. */
export class Ignored extends Schema.TaggedClass<
  Ignored,
  Brand.Brand<"@usine/engine/engine/submission/Ignored">
>("@usine/engine/Ignored")("Ignored", {
  /** The recorded event that cannot open a run. */
  eventId: EventId,
  /** Why this event was superseded or revoked; see `IgnoreReason`. */
  reason: IgnoreReason,
}) {}

/**
 * A result for an Event that waits because the Agent of `runId` stopped with a question or
 * blocker, or failed on its configuration. After a stop, it opens a Run once the operator resolves
 * the stop, or a later Event replaces it when the Item changes (#241, #341). After a configuration
 * failure, it opens a Run at a sighting with a changed Agent definition, or once the operator
 * retries or resolves `runId`.
 */
export class Suppressed extends Schema.TaggedClass<
  Suppressed,
  Brand.Brand<"@usine/engine/engine/submission/Suppressed">
>("@usine/engine/Suppressed")("Suppressed", {
  /** The event waiting for suppression to end. */
  eventId: EventId,
  /** The run whose unresolved question, blocker, or configuration failure suppresses the item. */
  runId: RunId,
}) {}

/** A result for an Event that opened no Run because the Item needs a cycle-budget reset. */
export class CycleBlocked extends Schema.TaggedClass<
  CycleBlocked,
  Brand.Brand<"@usine/engine/engine/submission/CycleBlocked">
>("@usine/engine/CycleBlocked")("CycleBlocked", {
  /** The event that could not open a run within the cycle budget. */
  eventId: EventId,
  /** The open ask that the operator must reset before further admission. */
  ask: CycleBudgetAsk,
}) {}

/**
 * The outcome of recording a trigger match: its run, queued event, suppression, ignore reason, or
 * cycle-budget ask.
 */
export const SubmissionResult = Schema.Union([Claimed, Queued, Suppressed, Ignored, CycleBlocked]);

export type SubmissionResult = typeof SubmissionResult.Type;
