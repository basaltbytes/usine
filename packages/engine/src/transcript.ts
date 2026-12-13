import * as AttemptChannel from "@usine/core/attempt/channel";
import { AttemptId, TranscriptSequence } from "@usine/core/attempt";
import { type Brand, Schema } from "effect";

export { TranscriptSequence } from "@usine/core/attempt";

/**
 * The stored protocol versions that need a separate schema: v3 and v4 inbound frames have no
 * session target and only Steer or Interrupt payloads.
 */
const LEGACY_TRANSCRIPT_PROTOCOL_VERSIONS = [3, 4] as const;
const LegacyVersion = Schema.Literals(LEGACY_TRANSCRIPT_PROTOCOL_VERSIONS);

const LegacyOutboundEnvelope = Schema.Struct({
  ...AttemptChannel.OutboundEnvelope.fields,
  version: LegacyVersion,
});

const LegacyInboundEnvelope = Schema.TaggedStruct("InboundEnvelope", {
  version: LegacyVersion,
  attemptId: AttemptId,
  sequence: AttemptChannel.Sequence,
  sentAt: Schema.DateTimeUtcFromString,
  payload: Schema.Union([AttemptChannel.Steer, AttemptChannel.Interrupt]),
});

/**
 * The stored protocol versions that the current schema still decodes; v7 changed only the
 * unstored `Start` frame. Each version bump must add the retired version here.
 */
const COMPATIBLE_TRANSCRIPT_PROTOCOL_VERSIONS = [5, 6] as const;
const CompatibleVersion = Schema.Literals(COMPATIBLE_TRANSCRIPT_PROTOCOL_VERSIONS);

/** A stored envelope of protocol v3 to v7; the live channel uses only v7. */
const TranscriptEnvelope = Schema.Union([
  AttemptChannel.Envelope,
  Schema.Struct({ ...AttemptChannel.OutboundEnvelope.fields, version: CompatibleVersion }),
  Schema.Struct({ ...AttemptChannel.InboundEnvelope.fields, version: CompatibleVersion }),
  LegacyOutboundEnvelope,
  LegacyInboundEnvelope,
]);

/** An append-only row of an Attempt transcript. */
export class TranscriptEntry extends Schema.Class<
  TranscriptEntry,
  Brand.Brand<"@usine/engine/transcript/TranscriptEntry">
>("@usine/engine/TranscriptEntry")({
  /** The database-wide append position, used for paging across stored entries. */
  sequence: TranscriptSequence,
  /** The attempt whose channel produced this entry. */
  attemptId: AttemptId,
  /**
   * Whether the envelope was sent to the attempt (`inbound`) or received from it (`outbound`).
   */
  direction: AttemptChannel.Direction,
  /**
   * The stored channel envelope, accepting protocol versions 3 through 7 for historical
   * transcripts.
   */
  envelope: TranscriptEnvelope,
  /** The UTC time the engine recorded the envelope, distinct from its sender's `sentAt`. */
  receivedAt: Schema.DateTimeUtc,
}) {}

/** A query for all rows of one Attempt, in append order. */
export class TranscriptAllQuery extends Schema.TaggedClass<
  TranscriptAllQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptAllQuery">
>("@usine/engine/TranscriptAllQuery")("TranscriptAllQuery", {
  /** The attempt whose stored transcript to query. */
  attemptId: AttemptId,
}) {}

/** A query for each session's launch metadata, latest lifecycle, and supervision receipt. */
export class TranscriptSessionsQuery extends Schema.TaggedClass<
  TranscriptSessionsQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptSessionsQuery">
>("@usine/engine/TranscriptSessionsQuery")("TranscriptSessionsQuery", {
  /** The attempt whose stored transcript to query. */
  attemptId: AttemptId,
}) {}

/** The latest wait state and background work snapshot per session, in append order. */
export class TranscriptBackgroundQuery extends Schema.TaggedClass<
  TranscriptBackgroundQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptBackgroundQuery">
>("@usine/engine/TranscriptBackgroundQuery")("TranscriptBackgroundQuery", {
  attemptId: AttemptId,
}) {}

/** The latest worker notice, including recovery, regardless of later session activity. */
export class TranscriptWorkerQuery extends Schema.TaggedClass<
  TranscriptWorkerQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptWorkerQuery">
>("@usine/engine/TranscriptWorkerQuery")("TranscriptWorkerQuery", {
  /** The attempt whose stored transcript to query. */
  attemptId: AttemptId,
}) {}

/** A query for each session's highest `SessionTokensUpdated` report, which is its cumulative usage. */
export class TranscriptUsageQuery extends Schema.TaggedClass<
  TranscriptUsageQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptUsageQuery">
>("@usine/engine/TranscriptUsageQuery")("TranscriptUsageQuery", {
  /** The attempt whose stored transcript to query. */
  attemptId: AttemptId,
}) {}

/** A query for up to `limit` rows after `after`, in append order. */
export class TranscriptTailQuery extends Schema.TaggedClass<
  TranscriptTailQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptTailQuery">
>("@usine/engine/TranscriptTailQuery")("TranscriptTailQuery", {
  /** The attempt whose stored transcript to query. */
  attemptId: AttemptId,
  /** The last row already received, excluded from the response. */
  after: TranscriptSequence,
  /** The maximum number of rows to return; must be a positive integer. */
  limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
}) {}

/** A query for the newest `limit` rows before `before`, returned in append order. */
export class TranscriptPageQuery extends Schema.TaggedClass<
  TranscriptPageQuery,
  Brand.Brand<"@usine/engine/transcript/TranscriptPageQuery">
>("@usine/engine/TranscriptPageQuery")("TranscriptPageQuery", {
  /** The attempt whose stored transcript to query. */
  attemptId: AttemptId,
  /** The earliest row already loaded, excluded from the response, or `None` to start at the tail. */
  before: Schema.Option(TranscriptSequence),
  /** The maximum number of rows to return; must be a positive integer. */
  limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
}) {}

/**
 * Selects one attempt's transcript: all entries, session metadata, worker status, usage reports,
 * or a page in append order.
 */
export const TranscriptQuery = Schema.Union([
  TranscriptAllQuery,
  TranscriptSessionsQuery,
  TranscriptWorkerQuery,
  TranscriptBackgroundQuery,
  TranscriptUsageQuery,
  TranscriptTailQuery,
  TranscriptPageQuery,
]);

export type TranscriptQuery = typeof TranscriptQuery.Type;
