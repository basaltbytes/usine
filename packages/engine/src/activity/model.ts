import type { ActivityActor, ActivityCategory, ActivityEvent } from "@usine/core/activity";
import { ActivitySequence } from "@usine/core/activity";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { OperatorActor } from "@usine/core/operator";
import type { StreamName } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { DateTime, Duration, Option, type Schema } from "effect";

/** How long the log keeps an entry after its event happened. */
export const ACTIVITY_RETENTION = Duration.days(90);

/** An event to append, with what it happened to. */
export interface ActivityDraft {
  readonly event: ActivityEvent;
  /** When the event happened, which can be before usine learned of it. */
  readonly at: DateTime.Utc;
  /** Who caused the event, or `None` when nothing says who did. */
  readonly actor: Option.Option<ActivityActor>;
  /** `None` for an event of the instance, which only a reader of the instance sees. */
  readonly repository: Option.Option<RepositoryName>;
  readonly itemKey: Option.Option<ItemKey>;
  readonly run: Option.Option<RunId>;
  readonly loop: Option.Option<LoopName>;
  /**
   * Identifies an event that usine learns from two sources. The log keeps the first entry with a
   * key and ignores later ones.
   */
  readonly onceKey: Option.Option<string>;
}

/**
 * The part of the stored item that an entry shows. `title` and `url` are the fields of the item's
 * payload, null when it has none. Only the plugin of the stream knows whether they are usable.
 */
export interface ActivityItem {
  readonly stream: StreamName;
  /** The title as of the read, not of the event. */
  readonly title: Schema.Json;
  readonly url: Schema.Json;
}

/** A stored entry of the log. */
export interface ActivityEntry extends Omit<ActivityDraft, "onceKey" | "itemKey"> {
  readonly sequence: ActivitySequence;
  readonly category: ActivityCategory;
  readonly failed: boolean;
  /** `None` for an entry without an item, or when the scope doesn't include the item. */
  readonly itemKey: Option.Option<ItemKey>;
  /** `None` when usine doesn't store the item, or for an entry without one. */
  readonly item: Option.Option<ActivityItem>;
}

/** Where a page starts and in which direction it reads. */
export type ActivityCursor =
  /** The newest entries, newest first. */
  | { readonly _tag: "Latest" }
  /** The entries before `sequence`, newest first. */
  | { readonly _tag: "Before"; readonly sequence: ActivitySequence }
  /** The entries after `sequence`, oldest first. */
  | { readonly _tag: "After"; readonly sequence: ActivitySequence };

/**
 * What the reader is allowed to see. `Repositories` selects the entries of the repositories, and
 * shows and selects an entry's item only if usine stores the item in one of them or without a
 * repository: a run can work in another repository than the one of its item.
 */
export type ActivityScope =
  | { readonly _tag: "Instance" }
  | { readonly _tag: "Repositories"; readonly repositories: ReadonlyArray<RepositoryName> };

export interface ActivityQuery {
  readonly cursor: ActivityCursor;
  /** The most entries to return. */
  readonly limit: number;
  readonly scope: ActivityScope;
  /** Selects entries of any of these categories; `None` selects every category. */
  readonly categories: Option.Option<ReadonlyArray<ActivityCategory>>;
  /** Selects entries of a project: those of its repositories, and those of its loops. */
  readonly project: Option.Option<{
    readonly name: string;
    readonly repositories: ReadonlyArray<RepositoryName>;
  }>;
  readonly itemKey: Option.Option<ItemKey>;
  readonly run: Option.Option<RunId>;
  readonly failed: Option.Option<boolean>;
}

export interface ActivityPage {
  /** In the cursor's direction. */
  readonly entries: ReadonlyArray<ActivityEntry>;
  /** Whether more matching entries follow the last one in the cursor's direction. */
  readonly more: boolean;
}

/** Returns the member as an actor, or `None` when no member was recorded. */
export const memberActor = (member: Option.Option<OperatorActor>): Option.Option<ActivityActor> =>
  Option.map(member, (name) => ({ kind: "member", name }));

/** The key that keeps one `item.merged` entry for a merge made in usine and then read from GitHub. */
export const mergedOnceKey = (itemKey: ItemKey) => Option.some(`merged:${itemKey}`);

/**
 * The key that keeps one `item.moved` entry for a board move at `at` that usine logs when GitHub
 * accepts it, and again when it reads the changed labels.
 */
export const movedOnceKey = (itemKey: ItemKey, at: DateTime.Utc) =>
  Option.some(`moved:${itemKey}:${DateTime.formatIso(at)}`);
