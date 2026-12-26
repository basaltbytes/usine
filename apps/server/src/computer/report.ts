import { AgentView } from "@usine/api/computer/agents";
import { ComputerName, harnessReportChecks, MAX_REPORTED_HARNESSES } from "@usine/core/computer";
import { Console, Effect, Schema } from "effect";
import { LinkEndReason } from "./errors.ts";

/**
 * What `usine computer --report` writes about its link, as one JSON object per line, for the app
 * that started it.
 */
export const ComputerReport = Schema.Union([
  /** The instance accepted the link. `name` is the computer's name there. */
  Schema.TaggedStruct("Connected", { name: ComputerName }),
  /** The link closed, which stopped its turns. The process opens it again by itself. */
  Schema.TaggedStruct("Disconnected", {}),
  /** How many turns are open on this computer, those that wait for a place included. */
  Schema.TaggedStruct("Turns", { open: Schema.Int }),
  /** The link ended for good, and the process with it. */
  Schema.TaggedStruct("Ended", { reason: LinkEndReason, message: Schema.NonEmptyString }),
]);
export type ComputerReport = typeof ComputerReport.Type;

/** Takes each report of a link. */
export type WriteReport = (report: ComputerReport) => Effect.Effect<void>;

const line = <A, E>(schema: Schema.Codec<A, E>) => {
  const encode = Schema.encodeEffect(schema.pipe(Schema.toCodecJson, Schema.fromJsonString));
  return (value: A) => encode(value).pipe(Effect.orDie, Effect.flatMap(Console.log));
};

/** Writes a report as a line of standard output. */
export const writeReport: WriteReport = line(ComputerReport);

/** What a check found about the agents here. Only this computer reads the paths. */
export const CheckedAgents = Schema.Array(
  Schema.Struct({
    ...AgentView.fields,
    /** The program that a turn runs, or null when there is none. */
    path: Schema.NullOr(Schema.String),
  }).check(...harnessReportChecks),
).check(Schema.isMaxLength(MAX_REPORTED_HARNESSES));

/** Writes what a check found as a line of standard output. */
export const writeAgents = line(CheckedAgents);
