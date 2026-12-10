import { OperatorActor } from "@usine/core/operator";
import { AttentionKey } from "@usine/core/attention";
import { type Brand, Schema } from "effect";

export { AttentionKey, AttentionRevision } from "@usine/core/attention";

/**
 * An operator dismissal of one attention entry revision, with the first recorded login and time.
 */
export class AttentionAcknowledgement extends Schema.Class<
  AttentionAcknowledgement,
  Brand.Brand<"@usine/engine/attention/model/AttentionAcknowledgement">
>("@usine/engine/AttentionAcknowledgement")({
  ...AttentionKey.fields,
  /** The operator login, or `None` when no login was recorded. */
  dismissedBy: Schema.OptionFromNullOr(OperatorActor),
  /** The UTC time of the first dismissal for this entry ID and revision. */
  dismissedAt: Schema.DateTimeUtcFromString,
}) {}
