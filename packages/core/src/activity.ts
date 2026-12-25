import { Schema } from "effect";
import { Harness } from "./agent/brain.ts";
import { AttemptNumber } from "./attempt/attempt.ts";
import { PullRequestNumber } from "./item.ts";
import { OutcomeName } from "./loop.ts";
import { CommitSha } from "./repository.ts";
import { RunId } from "./run/id.ts";
import { WorkerName } from "./worker.ts";

/**
 * The position of an entry in the activity log: ascending in the order in which usine stored it.
 * The first entry has 1, so reading after 0 starts at the oldest entry.
 */
export const ActivitySequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  // Stryker disable next-line StringLiteral: The brand distinguishes types at compile time. The check validates the sequence.
  Schema.brand("ActivitySequence"),
);
export type ActivitySequence = typeof ActivitySequence.Type;

/** The groups of event types that a read of the activity log can select. */
export const ActivityCategory = Schema.Literals(["runs", "checks", "labels", "items", "loops"]);
export type ActivityCategory = typeof ActivityCategory.Type;

/**
 * Who caused an event: a member of the instance, a GitHub account that usine knows no member for,
 * an agent, or usine itself.
 */
export const ActivityActor = Schema.Struct({
  kind: Schema.Literals(["member", "github", "agent", "usine"]),
  /** The member's or account's login, the agent's name, `GitHub`, or `usine`. */
  name: Schema.NonEmptyString,
});
export type ActivityActor = typeof ActivityActor.Type;

/** usine as the cause of an event that no member, agent, or GitHub account caused. */
export const usineActor: ActivityActor = { kind: "usine", name: "usine" };

const event = <const Type extends string, const Details extends Schema.Struct.Fields>(
  type: Type,
  details: Details,
) => Schema.Struct({ type: Schema.Literal(type), details: Schema.Struct(details) });

const LabelNames = Schema.Array(Schema.NonEmptyString);
const checksDetails = { head: CommitSha };

/** What happened: one member for each event type, with the fields that only this type has. */
export const ActivityEvent = Schema.Union([
  event("run.opened", {
    /** Whether the run's loop requires approval. */
    approval: Schema.Boolean,
  }),
  event("run.approved", {}),
  event("run.retried", {
    /** Whether the member changed the task or the agent. */
    edited: Schema.Boolean,
  }),
  event("run.failure-resolved", {}),
  event("run.waiting-for-checks", { pullRequest: PullRequestNumber, head: CommitSha }),
  event("run.closed", {
    state: Schema.Literals(["Succeeded", "Failed", "HandedOff", "Canceled"]),
    outcome: Schema.NullOr(OutcomeName),
    /** The tag of the failure that closed the run as failed. */
    failure: Schema.NullOr(Schema.NonEmptyString),
    /** The run that a handed-off run continues in. */
    fixRun: Schema.NullOr(RunId),
  }),
  event("attempt.started", { number: AttemptNumber, worker: WorkerName, harness: Harness }),
  event("attempt.failed", {
    number: AttemptNumber,
    /** The tag of the failure. */
    failure: Schema.NonEmptyString,
  }),
  event("checks.passed", checksDetails),
  event("checks.failed", checksDetails),
  event("labels.changed", { added: LabelNames, removed: LabelNames }),
  event("item.moved", { fromLane: Schema.NonEmptyString, toLane: Schema.NonEmptyString }),
  event("item.opened", {}),
  event("item.closed", {}),
  event("item.reopened", {}),
  event("item.merged", {}),
  event("item.reviewed", { state: Schema.Literals(["approved", "changes-requested"]) }),
  event("loop.paused", {}),
  event("loop.resumed", {}),
]);
export type ActivityEvent = typeof ActivityEvent.Type;
export type ActivityType = ActivityEvent["type"];

const categories = {
  "run.opened": "runs",
  "run.approved": "runs",
  "run.retried": "runs",
  "run.failure-resolved": "runs",
  "run.waiting-for-checks": "checks",
  "run.closed": "runs",
  "attempt.started": "runs",
  "attempt.failed": "runs",
  "checks.passed": "checks",
  "checks.failed": "checks",
  "labels.changed": "labels",
  "item.moved": "labels",
  "item.opened": "items",
  "item.closed": "items",
  "item.reopened": "items",
  "item.merged": "items",
  "item.reviewed": "items",
  "loop.paused": "loops",
  "loop.resumed": "loops",
} as const satisfies Record<ActivityType, ActivityCategory>;

/** Returns the category of an event type. */
export const activityCategory = (type: ActivityType): ActivityCategory => categories[type];

/** Whether an event reports a failure: a failed attempt, failed checks, or a run closed as failed. */
export const isActivityFailure = (event: ActivityEvent): boolean => {
  switch (event.type) {
    case "attempt.failed":
    case "checks.failed":
      return true;
    case "run.closed":
      return event.details.state === "Failed";
    default:
      return false;
  }
};
