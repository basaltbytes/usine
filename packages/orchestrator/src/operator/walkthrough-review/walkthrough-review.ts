import { AccessDenied } from "@usine/core/access";
import type { LoadedInstance } from "@usine/config/instance";
import { ActingMember } from "@usine/core/operator";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { type Brand, Context, Effect, Layer, Option, Schema } from "effect";
import type { StepOutputPrunedError } from "@usine/engine/step-outputs";
import type { RunStoreError } from "@usine/engine/engine";
import {
  WalkthroughReviewKey,
  WalkthroughReviewStore,
  type WalkthroughReviewStoreError,
} from "../../walkthrough-review/store.ts";
import type { WalkthroughReviewState } from "../../walkthrough-review/model.ts";
import { RunPages } from "../run-pages/run-pages.ts";
import type { StepOutputNotFoundError } from "../run-pages/view.ts";

/** The review marks name another commit than the one the walkthrough was pinned to. */
export class WalkthroughStampMismatchError extends Schema.TaggedError<
  WalkthroughStampMismatchError,
  Brand.Brand<"@usine/orchestrator/operator/walkthrough-review/WalkthroughStampMismatchError">
>("@usine/orchestrator/WalkthroughStampMismatchError")("WalkthroughStampMismatchError", {
  runId: RunId,
  output: StepOutputName,
  /** The commit that the review marks name. */
  stamp: Schema.String,
  /** The `commit` of the output's walkthrough content, or `None` when its content names none. */
  commit: Schema.Option(Schema.String),
}) {}

// The viewer stamps marks with the walkthrough's `commit`: the commit its source was written at,
// which differs from the output's commit when the walkthrough was compiled again at a later head.
const WalkthroughPin = Schema.Struct({ commit: Schema.String });
const walkthroughCommit = (content: Schema.Json) =>
  Option.map(Schema.decodeUnknownOption(WalkthroughPin)(content), ({ commit }) => commit);

const makeWalkthroughReviews = Effect.gen(function* () {
  const pages = yield* RunPages;
  const store = yield* WalkthroughReviewStore;

  /** The key of the calling member's marks on the output; a request without a member is refused. */
  const keyOf = Effect.fnUntraced(function* (runId: RunId, output: StepOutputName) {
    const member = yield* ActingMember;
    if (Option.isNone(member)) {
      yield* Effect.logWarning("Walkthrough review refused for a credential without a member", {
        runId,
        output,
      });
      return yield* AccessDenied.make({ permission: "read" });
    }
    return WalkthroughReviewKey.make({ member: member.value, runId, output });
  });

  const walkthroughReview = Effect.fn("Operator.walkthroughReview")(function* (
    instance: LoadedInstance,
    runId: RunId,
    output: StepOutputName,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, output });
    yield* pages.outputRef(instance, runId, output);
    const key = yield* keyOf(runId, output);
    const state = yield* store.read(key);
    yield* Effect.logDebug("Read walkthrough review marks", {
      runId,
      output,
      saved: Option.isSome(state),
    });
    return state;
  });

  const saveWalkthroughReview = Effect.fn("Operator.saveWalkthroughReview")(function* (
    instance: LoadedInstance,
    runId: RunId,
    output: StepOutputName,
    state: WalkthroughReviewState,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, output });
    const stored = yield* pages.outputContent(instance, runId, output);
    const commit = walkthroughCommit(stored.content);
    if (!Option.contains(commit, state.stamp)) {
      yield* Effect.logInfo(
        "Walkthrough review refused; its stamp isn't the walkthrough's commit",
        {
          runId,
          output,
          stamp: state.stamp,
          commit: Option.getOrNull(commit),
        },
      );
      return yield* WalkthroughStampMismatchError.make({
        runId,
        output,
        stamp: state.stamp,
        commit,
      });
    }
    const key = yield* keyOf(runId, output);
    yield* store.write(key, state);
    yield* Effect.logInfo("Saved walkthrough review marks", {
      runId,
      output,
      sections: Object.keys(state.sections).length,
      files: Object.keys(state.files).length,
    });
  });

  return { walkthroughReview, saveWalkthroughReview } as const;
});

/**
 * Reads and saves the calling member's review marks on a step output. Both check that the caller
 * can read the output's Run, as a read of the output does.
 */
export class WalkthroughReviews extends Context.Service<
  WalkthroughReviews,
  {
    /**
     * Reads the calling member's marks on output `output` of the Run, or `None` when they saved
     * none. Fails with `AccessDenied` for a request without a member.
     */
    readonly walkthroughReview: (
      instance: LoadedInstance,
      runId: RunId,
      output: StepOutputName,
    ) => Effect.Effect<
      Option.Option<WalkthroughReviewState>,
      AccessDenied | StepOutputNotFoundError | RunStoreError | WalkthroughReviewStoreError
    >;
    /**
     * Replaces the calling member's marks on output `output` of the Run with `state`. Fails with
     * `WalkthroughStampMismatchError` when `state.stamp` isn't the `commit` of the output's
     * walkthrough content, and with `StepOutputPrunedError` when retention removed it.
     */
    readonly saveWalkthroughReview: (
      instance: LoadedInstance,
      runId: RunId,
      output: StepOutputName,
      state: WalkthroughReviewState,
    ) => Effect.Effect<
      void,
      | AccessDenied
      | StepOutputPrunedError
      | StepOutputNotFoundError
      | RunStoreError
      | WalkthroughReviewStoreError
      | WalkthroughStampMismatchError
    >;
  }
>()("@usine/orchestrator/operator/walkthrough-review/walkthrough-review/WalkthroughReviews") {
  static readonly layer = Layer.effect(WalkthroughReviews, makeWalkthroughReviews);
}
