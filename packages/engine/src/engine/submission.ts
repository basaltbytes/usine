import { FactoryDepth } from "@usine/core/factory-event";
import { CheckRunName } from "@usine/core/check-run";
import { jsonKey } from "@usine/core/json-key";
import { CiHandoff, CiMissingLoopLabels, CiPolicy } from "@usine/core/ci";
import { Agent } from "@usine/core/agent";
import {
  BaseBranchFailsRefund,
  CycleGeneration,
  CycleLimit,
  DEFAULT_CYCLE_LIMIT,
} from "@usine/core/cycle-budget";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { PluginName } from "@usine/core/plugin";
import { ItemKey, ItemRef } from "@usine/core/item";
import {
  ItemMode,
  DEFAULT_ITEM_MODE,
  LoopName,
  ApprovalRequirement,
  LoopPermissions,
} from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalDecision } from "@usine/core/run/approval";
import { StepName } from "@usine/core/step";
import { TargetWorkers } from "@usine/core/worker";
import { type Brand, Effect, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";

/** A matched Event with its Loop, Item, and Run settings. */
export class Submission extends Schema.Class<
  Submission,
  Brand.Brand<"@usine/engine/engine/submission/Submission">
>("@usine/engine/Submission")({
  /**
   * The trigger match and its dedup key, recorded before the engine decides whether to open a run.
   */
  event: Event,
  factoryDepth: FactoryDepth.pipe(
    Schema.withConstructorDefault(Effect.succeed(FactoryDepth.make(0))),
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
  ),
  /** The item identity used to serialize runs of this loop and apply its cycle budget. */
  itemKey: ItemKey,
  subject: Schema.OptionFromNullOr(ItemRef).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** The submitting plugin. Replayed events recover ownership from the projection or budget. */
  source: Schema.Option(PluginName).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeedNone)),
  /** The qualified loop identity for the match. */
  loop: LoopName,
  /** The name under which the run stores its agent action result. */
  step: StepName,
  /** Whether the run must wait for an operator approval before execution. */
  approval: ApprovalRequirement,
  /** The approval decision when the Event matched, or `None` for older Events. */
  approvalDecision: Schema.Option(ApprovalDecision).pipe(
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
  /** Base head evidence kept with a CI fix until its run reserves a cycle. */
  ciRefund: Schema.Option(BaseBranchFailsRefund).pipe(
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
  /** The exact plugin instructions before the outcome list, including any label sentence. */
  effectInstructions: Schema.Option(Schema.NonEmptyString).pipe(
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
  /** Branch access, or None for a stream without items. */
  itemMode: Schema.OptionFromNullOr(ItemMode).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<ItemMode>(DEFAULT_ITEM_MODE)),
    Schema.withConstructorDefault(Effect.succeedSome<ItemMode>(DEFAULT_ITEM_MODE)),
  ),
  /** The repository access of the Run's Attempts, from the Loop at match time. */
  permissions: LoopPermissions.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("write" as const)),
    Schema.withConstructorDefault(Effect.succeed("write" as const)),
  ),
  /**
   * The Workers that the Loop targeted when the Run opened, or `None` when it targeted none. They
   * limit the Run only after the instance loses the Loop. An Event recorded before this field
   * existed reads as `None`: its Loop couldn't have targets then, so it loses no restriction.
   */
  loopWorkers: Schema.Option(TargetWorkers).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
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
   * The rendered loop task before any edit-and-retry amendment, including the generated
   * effect, outcome, CI and issue instructions.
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
