import { OperatorActor } from "@usine/core/operator";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { type Brand, Context, type Effect, type Option, Schema } from "effect";

/** When a reader marked a section or file reviewed, and the content hash they marked. */
export const WalkthroughReviewMark = Schema.Struct({
  hash: Schema.String,
  at: Schema.String,
});
export type WalkthroughReviewMark = typeof WalkthroughReviewMark.Type;

/**
 * A reader's review marks on one walkthrough: the balade viewer's `ReviewState`, which
 * `@balade/core` exports only as a type. `stamp` is the commit that the walkthrough is pinned to.
 */
export const WalkthroughReviewState = Schema.Struct({
  version: Schema.Literal(1),
  walkthrough: Schema.String,
  /** The pull request's number; absent for a walkthrough of a spec or plan, which has none. */
  pr: Schema.optionalKey(Schema.Int),
  stamp: Schema.String,
  /** Keyed by section ID. */
  sections: Schema.Record(Schema.String, WalkthroughReviewMark),
  /** Keyed by `<section-id>//<path>`. */
  files: Schema.Record(Schema.String, WalkthroughReviewMark),
}).annotate({
  title: "WalkthroughReviewState",
  description: "A member's review marks on one walkthrough, in the balade viewer's format.",
});
export type WalkthroughReviewState = typeof WalkthroughReviewState.Type;

/** The member and the step output whose review marks are stored together. */
export class WalkthroughReviewKey extends Schema.Class<
  WalkthroughReviewKey,
  Brand.Brand<"@usine/orchestrator/walkthrough-review/store/WalkthroughReviewKey">
>("@usine/orchestrator/WalkthroughReviewKey")({
  member: OperatorActor,
  runId: RunId,
  output: StepOutputName,
}) {}

/** The walkthrough review store couldn't read or write. */
export class WalkthroughReviewStoreError extends Schema.TaggedError<
  WalkthroughReviewStoreError,
  Brand.Brand<"@usine/orchestrator/walkthrough-review/store/WalkthroughReviewStoreError">
>("@usine/orchestrator/WalkthroughReviewStoreError")("WalkthroughReviewStoreError", {
  operation: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {}

/** Stores each member's review marks on each step output, one state per key. */
export class WalkthroughReviewStore extends Context.Service<
  WalkthroughReviewStore,
  {
    /** Reads the marks stored for `key`, or `None` when the member saved none. */
    readonly read: (
      key: WalkthroughReviewKey,
    ) => Effect.Effect<Option.Option<WalkthroughReviewState>, WalkthroughReviewStoreError>;
    /** Replaces the marks stored for `key` with `state`. */
    readonly write: (
      key: WalkthroughReviewKey,
      state: WalkthroughReviewState,
    ) => Effect.Effect<void, WalkthroughReviewStoreError>;
  }
>()("@usine/orchestrator/walkthrough-review/store/WalkthroughReviewStore") {}
