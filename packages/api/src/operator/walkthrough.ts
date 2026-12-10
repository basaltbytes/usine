import { Schema } from "effect";

/** When a reader marked a section or file reviewed, and the content hash they marked. */
const WalkthroughReviewMark = Schema.Struct({
  hash: Schema.String,
  at: Schema.String,
});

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
