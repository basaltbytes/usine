import { ActivityActor, ActivityEvent, ActivitySequence } from "@usine/core/activity";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { type Brand, Schema, Tuple } from "effect";
import { openUnion } from "./open-union.ts";

/** The issue or pull request of an activity entry, as usine stores it now. */
export class ActivityItemView extends Schema.Class<
  ActivityItemView,
  Brand.Brand<"@usine/api/activity/ActivityItemView">
>("@usine/api/ActivityItemView")({
  /** The stored item identity, which `item` of the activity read selects. */
  itemKey: ItemKey,
  /** Whether the item is an issue or pull request. */
  kind: Schema.Literals(["issue", "pr"]),
  /** The GitHub item number within its repository. */
  number: PullRequestNumber,
  /** The last polled GitHub title, not the title at the time of the event. */
  title: Schema.String,
  /** The GitHub URL for the item. */
  url: Schema.NonEmptyString,
}) {}

const entryFields = {
  /** The entry's position: ascending in the order in which usine learned of the events. */
  sequence: ActivitySequence,
  /** When the event happened, as an ISO 8601 timestamp. It can be before the previous entry's. */
  at: Schema.String,
  /** The group of the event's type: `runs`, `checks`, `labels`, `items`, or `loops`. */
  category: Schema.NonEmptyString,
  /** Whether the event is a failure. */
  failed: Schema.Boolean,
  /** Who caused the event, or null when unknown. */
  actor: Schema.NullOr(ActivityActor),
  /** The project of the event's repository or loop, or null for one without a project now. */
  project: Schema.NullOr(ProjectId),
  /** The event's repository, or null for an event of the instance. */
  repository: Schema.NullOr(RepositoryName),
  /**
   * The event's issue or pull request, or null when usine stores none, when the caller can't read
   * its repository, or when its title or URL isn't usable.
   */
  item: Schema.NullOr(ActivityItemView),
  /** The event's run with its loop, or null for an event without one. */
  run: Schema.NullOr(Schema.Struct({ id: RunId, loop: LoopName })),
  /** The event's loop, or null for an event without one. */
  loop: Schema.NullOr(LoopName),
  /** The event in one plain sentence. */
  summary: Schema.NonEmptyString,
};

/** The entries whose types this revision knows, each with its `details`. */
export const KnownActivityEntryView = ActivityEvent.mapMembers(
  Tuple.map(Schema.fieldsAssign(entryFields)),
);
export type KnownActivityEntryView = typeof KnownActivityEntryView.Type;

/**
 * An entry of the activity log. A type that a later revision adds decodes to
 * `{ type: "Unknown", tag }` with the fields of every entry, so `summary` still tells what
 * happened.
 */
export const ActivityEntryView = openUnion(KnownActivityEntryView.members, entryFields, {
  key: "type",
});
export type ActivityEntryView = typeof ActivityEntryView.Type;

/** A page of the activity log. */
export class ActivityPageView extends Schema.Class<
  ActivityPageView,
  Brand.Brand<"@usine/api/activity/ActivityPageView">
>("@usine/api/ActivityPageView")({
  /** Newest first, or oldest first after `after`. */
  entries: Schema.Array(ActivityEntryView),
  /**
   * The sequence to pass as the same cursor for the next page, or null when no entry follows. A
   * read without a cursor continues with `before`.
   */
  next: Schema.NullOr(ActivitySequence),
}) {}
