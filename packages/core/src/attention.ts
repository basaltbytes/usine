import { type Brand, Schema } from "effect";

/**
 * The content revision of an attention entry; a changed revision requires a new dismissal.
 */
export const AttentionRevision = Schema.NonEmptyString.pipe(Schema.brand("AttentionRevision"));
export type AttentionRevision = typeof AttentionRevision.Type;

/** The exact content of an attention entry that the operator acknowledged. */
export class AttentionKey extends Schema.Class<
  AttentionKey,
  Brand.Brand<"@usine/core/attention/AttentionKey">
>("@usine/engine/AttentionKey")({
  /**
   * The stable identity of the attention entry; pair it with `revision` to dismiss its exact
   * content.
   */
  id: Schema.NonEmptyString,
  /** The content revision acknowledged by the operator. */
  revision: AttentionRevision,
}) {}
