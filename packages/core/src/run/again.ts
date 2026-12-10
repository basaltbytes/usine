import { type Brand, Schema } from "effect";
import { closedStruct } from "../closed-struct.ts";
import { OperatorActor } from "../operator.ts";
import { RunId } from "./run.ts";
import { Claimed, CycleBlocked } from "./submission.ts";

/**
 * The origin of a Run created by running a succeeded or canceled Run again.
 * `requestedBy` is the recorded operator login, or `None` if unavailable.
 */
export class RunAgain extends Schema.Class<RunAgain, Brand.Brand<"@usine/core/run/again/RunAgain">>(
  "RunAgain",
)(
  closedStruct({
    /** The succeeded or canceled run that the operator requested to run again. */
    from: RunId,
    /** The requesting operator's login, or `None` if none was recorded. */
    requestedBy: Schema.OptionFromNullOr(OperatorActor),
  }),
) {}

/**
 * The result of a run again: `Claimed` with the new Run, or `CycleBlocked` with the Ask opened
 * because the Item's cycle budget is used up.
 */
export const RunAgainResult = Schema.Union([Claimed, CycleBlocked]);

export type RunAgainResult = typeof RunAgainResult.Type;
