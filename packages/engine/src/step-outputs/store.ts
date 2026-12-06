import { AttemptId } from "@usine/core/attempt";
import { ItemNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { StepOutput, StepOutputName, StepOutputRef, StepOutputType } from "@usine/core/step/output";
import { type Brand, Context, type DateTime, Effect, type Option, Schema } from "effect";
import { EnginePersistenceError } from "../engine/error.ts";

export { decompress } from "./gzip.ts";

/** The attempt and item associated with a batch of outputs. */
export class StepOutputContext extends Schema.Class<
  StepOutputContext,
  Brand.Brand<"@usine/engine/step-outputs/store/StepOutputContext">
>("StepOutputContext")({
  attemptId: AttemptId,
  runId: RunId,
  stepName: StepName,
  repository: RepositoryName,
  /** Schedule runs have no item number. */
  itemNumber: Schema.OptionFromNullOr(ItemNumber),
}) {}

/** Output metadata returned without reading its body. */
export class StoredStepOutput extends StepOutputRef.extend<StoredStepOutput>("StoredStepOutput")({
  ...StepOutputContext.fields,
  createdAt: Schema.DateTimeUtcFromString,
  /** The time retention deleted the body, or `None` while the store keeps it. */
  prunedAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/** An error for a read of an output whose body retention deleted; its metadata stays. */
export class StepOutputPrunedError extends Schema.TaggedError<
  StepOutputPrunedError,
  Brand.Brand<"@usine/engine/step-outputs/store/StepOutputPrunedError">
>("@usine/engine/StepOutputPrunedError")("StepOutputPrunedError", {
  /** The Attempt that stored the output. */
  attemptId: AttemptId,
  /** The name of the output that was read. */
  output: StepOutputName,
  /** The time retention deleted the body. */
  prunedAt: Schema.DateTimeUtc,
}) {}

/** An output's metadata and its stored body: the gzip encoding of its JSON content. */
export interface CompressedStepOutput {
  readonly output: StoredStepOutput;
  readonly gzip: Uint8Array;
}

/** Stores output bodies independently from run snapshots (ADR 0034). */
export class StepOutputStore extends Context.Service<
  StepOutputStore,
  {
    /**
     * Rewrites the same `(attemptId, name)` keys, preserving their creation times. A rewritten body
     * clears `prunedAt`.
     */
    readonly write: (
      context: StepOutputContext,
      outputs: ReadonlyArray<StepOutput>,
    ) => Effect.Effect<void, EnginePersistenceError>;
    /** Lists refs from succeeded attempts for an item, optionally restricted to an opaque type. */
    readonly list: (
      repository: RepositoryName,
      itemNumber: ItemNumber,
      type: Option.Option<StepOutputType>,
    ) => Effect.Effect<ReadonlyArray<StoredStepOutput>, EnginePersistenceError>;
    /**
     * Reads an output body only if its attempt succeeded. Fails with `StepOutputPrunedError` when
     * retention deleted the body.
     */
    readonly read: (
      attemptId: AttemptId,
      name: StepOutputName,
    ) => Effect.Effect<Option.Option<StepOutput>, EnginePersistenceError | StepOutputPrunedError>;
    /**
     * Reads an output's metadata and gzip body, without decoding it, only if its attempt succeeded.
     * Fails with `StepOutputPrunedError` when retention deleted the body.
     */
    readonly readCompressed: (
      attemptId: AttemptId,
      name: StepOutputName,
    ) => Effect.Effect<
      Option.Option<CompressedStepOutput>,
      EnginePersistenceError | StepOutputPrunedError
    >;
    /**
     * Deletes the body of each output whose Item closed or merged before `closedBefore`, whatever
     * its attempt's outcome, and records the deletion time as its `prunedAt`. The metadata stays.
     * The close time is the Item's last polled `mergedAt` or `closedAt`, or `updatedAt` for a pull
     * request closed without merging. An output of an open Item, of an Item that polling never
     * stored, or of a schedule Run keeps its body. Returns the number of bodies deleted.
     */
    readonly prune: (closedBefore: DateTime.Utc) => Effect.Effect<number, EnginePersistenceError>;
  }
>()("@usine/engine/step-outputs/store/StepOutputStore") {}
