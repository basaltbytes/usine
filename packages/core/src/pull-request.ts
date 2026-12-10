import { Schema } from "effect";

/** The state of a submitted pull request review. */
export const ReviewState = Schema.Literals([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
]);
export type ReviewState = typeof ReviewState.Type;
