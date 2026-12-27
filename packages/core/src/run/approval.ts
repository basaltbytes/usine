import { type Brand, Schema } from "effect";
import { closedStruct } from "../closed-struct.ts";
import { OperatorActor } from "../operator.ts";

/** The approval channel for authenticated operator actions. */
export const APPROVAL_CHANNELS = ["ui"] as const;
/** The authenticated web UI channel through which an operator approves a run. */
export const ApprovalChannel = Schema.Literals(APPROVAL_CHANNELS);
export type ApprovalChannel = typeof ApprovalChannel.Type;

/** Older approvals can have no recorded approver. */
export class ApprovalSource extends Schema.Class<
  ApprovalSource,
  Brand.Brand<"@usine/core/run/approval/ApprovalSource">
>("ApprovalSource")(
  closedStruct({
    /** The authenticated channel through which approval arrived. */
    channel: ApprovalChannel,
    /** The approving operator's login, or `None` for older approvals without attribution. */
    approver: Schema.OptionFromNullOr(OperatorActor),
  }),
) {}

/** A label of an Item with a recorded history, and the account that last added it. */
export class ApprovalLabel extends Schema.Class<
  ApprovalLabel,
  Brand.Brand<"@usine/core/run/approval/ApprovalLabel">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "ApprovalLabel",
)({
  label: Schema.String,
  /** The login of the account that added the label, or null if the source doesn't name it. */
  actor: Schema.NullOr(Schema.String),
  /** The source's kind of account, such as `User` or `Bot`, or null with an unknown account. */
  actorType: Schema.NullOr(Schema.String),
}) {}

/** What decided whether a Run needs an approval. */
export const ApprovalBasis = Schema.Literals(["loop", "condition", "identity", "condition-error"]);
/**
 * What decided whether a Run needs an approval: the Loop's fixed setting, its condition, the
 * personal identity that the condition can't be trusted with, or an error that kept the condition
 * from being evaluated.
 */
export type ApprovalBasis = typeof ApprovalBasis.Type;

/** Whether a Run needed an approval when its Event matched, and what decided it. */
export class ApprovalDecision extends Schema.Class<
  ApprovalDecision,
  Brand.Brand<"@usine/core/run/approval/ApprovalDecision">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "ApprovalDecision",
)({
  required: Schema.Boolean,
  /** What decided it. */
  basis: ApprovalBasis,
  /** The condition as written, or null for the basis `loop`. */
  condition: Schema.NullOr(Schema.String),
  /** Why the condition couldn't be evaluated, or null for the other bases. */
  error: Schema.NullOr(Schema.String),
  /** The label whose history the condition reads, or null if it reads none that the Item has. */
  askLabel: Schema.NullOr(Schema.String),
  /** The Item's labels with a recorded history; empty for the basis `loop`. */
  labels: Schema.Array(ApprovalLabel),
}) {}

/**
 * A Run's approval. `approvedAt` is when the approval Event arrived, and `source` is `None` for
 * older records.
 */
export class RunApproval extends Schema.Class<
  RunApproval,
  Brand.Brand<"@usine/core/run/approval/RunApproval">
>("RunApproval")({
  /** The time the approval event arrived. */
  approvedAt: Schema.DateTimeUtc,
  /** The approval channel and operator, or `None` for older records. */
  source: Schema.Option(ApprovalSource),
}) {}
