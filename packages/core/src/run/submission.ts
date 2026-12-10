import { type Brand, Schema } from "effect";
import { CycleBudgetAsk } from "../cycle-budget.ts";
import { EventId } from "../event.ts";
import type { CommitSha } from "../repository.ts";
import { RunId } from "./id.ts";

/** Revokes every event, or preserves CI fixes for an open PR's observed failing head. */
export type RevokeScope = "all" | { readonly openCiHead: CommitSha };

/** A result for an Event that has a Run; submitting it again returns the same Run ID. */
export class Claimed extends Schema.TaggedClass<
  Claimed,
  Brand.Brand<"@usine/core/run/submission/Claimed">
>("@usine/engine/Claimed")("Claimed", {
  /** The recorded event associated with the run. */
  eventId: EventId,
  /** The opened or previously claimed run; repeated submissions return this same ID. */
  runId: RunId,
}) {}

/** A result for an Event that waits until a running Attempt on the same Item finishes. */
export class Queued extends Schema.TaggedClass<
  Queued,
  Brand.Brand<"@usine/core/run/submission/Queued">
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
  Brand.Brand<"@usine/core/run/submission/Ignored">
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
  Brand.Brand<"@usine/core/run/submission/Suppressed">
>("@usine/engine/Suppressed")("Suppressed", {
  /** The event waiting for suppression to end. */
  eventId: EventId,
  /** The run whose unresolved question, blocker, or configuration failure suppresses the item. */
  runId: RunId,
}) {}

/** A result for an Event that opened no Run because the Item needs a cycle-budget reset. */
export class CycleBlocked extends Schema.TaggedClass<
  CycleBlocked,
  Brand.Brand<"@usine/core/run/submission/CycleBlocked">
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
