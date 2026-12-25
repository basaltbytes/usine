import { type Brand, Schema } from "effect";

/** `usine computer` can't start. */
export class ComputerStartError extends Schema.TaggedError<
  ComputerStartError,
  Brand.Brand<"@usine/server/computer/errors/ComputerStartError">
>("@usine/server/ComputerStartError")("ComputerStartError", { message: Schema.NonEmptyString }) {}

/**
 * Why a link ended for good: another process took the computer's ID, its member removed it or has
 * too many, the named side speaks an older protocol, or the instance refused the token.
 */
export const LinkEndReason = Schema.Literals([
  "replaced",
  "removed",
  "limit",
  "update-computer",
  "update-instance",
  "refused",
]);

/** The instance refused the computer or ended its link for good. */
export class ComputerLinkEnded extends Schema.TaggedError<
  ComputerLinkEnded,
  Brand.Brand<"@usine/server/computer/errors/ComputerLinkEnded">
>("@usine/server/ComputerLinkEnded")("ComputerLinkEnded", {
  reason: LinkEndReason,
  message: Schema.NonEmptyString,
}) {}

/** A request to the instance that didn't return what the computer asked for. */
export class InstanceRequestError extends Schema.TaggedError<
  InstanceRequestError,
  Brand.Brand<"@usine/server/computer/errors/InstanceRequestError">
>("@usine/server/InstanceRequestError")("InstanceRequestError", {
  message: Schema.NonEmptyString,
}) {}
