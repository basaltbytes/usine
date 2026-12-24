import { type Brand, Schema } from "effect";

/** `usine computer` can't start. */
export class ComputerStartError extends Schema.TaggedError<
  ComputerStartError,
  Brand.Brand<"@usine/server/computer/errors/ComputerStartError">
>("@usine/server/ComputerStartError")("ComputerStartError", { message: Schema.NonEmptyString }) {}

/** The instance refused the computer or ended its link for good. */
export class ComputerLinkEnded extends Schema.TaggedError<
  ComputerLinkEnded,
  Brand.Brand<"@usine/server/computer/errors/ComputerLinkEnded">
>("@usine/server/ComputerLinkEnded")("ComputerLinkEnded", { message: Schema.NonEmptyString }) {}

/** A request to the instance that didn't return what the computer asked for. */
export class InstanceRequestError extends Schema.TaggedError<
  InstanceRequestError,
  Brand.Brand<"@usine/server/computer/errors/InstanceRequestError">
>("@usine/server/InstanceRequestError")("InstanceRequestError", {
  message: Schema.NonEmptyString,
}) {}
