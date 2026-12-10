import { LaneItemState } from "@usine/core/project";
import { ItemKey, ItemNumber } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The kind of an entry of an Item: its body, a comment, a review, or a review comment. */
export const ItemEntryKind = Schema.Literals(["body", "comment", "review", "review-comment"]);

/** The kind of an entry of an item: its body, a comment, a review, or a review comment. */
export type ItemEntryKind = typeof ItemEntryKind.Type;

/** A position in an Item's entries: an entry index and an offset in that entry's text. */
export class ItemEntryCursor extends Schema.Class<
  ItemEntryCursor,
  Brand.Brand<"@usine/orchestrator/operator/item/view/ItemEntryCursor">
>("@usine/orchestrator/ItemEntryCursor")({
  /** The index of the entry; the body is entry 0. */
  entry: Count,
  /** The position in the entry's text, in UTF-16 code units. */
  offset: Count,
}) {}

/** The text of one entry of an Item, or the part of it that fits a page. */
export class ItemEntryView extends Schema.Class<
  ItemEntryView,
  Brand.Brand<"@usine/orchestrator/operator/item/view/ItemEntryView">
>("@usine/orchestrator/ItemEntryView")({
  /** The index of the entry; the body is entry 0. */
  entry: Count,
  /** Whether the entry is the body, a comment, a review, or a review comment. */
  kind: ItemEntryKind,
  /** The author's GitHub login, or null for a deleted account. */
  author: Schema.NullOr(Schema.String),
  /** When GitHub recorded the entry, as an ISO 8601 timestamp, or null for a review comment. */
  at: Schema.NullOr(Schema.String),
  /** The state of a review, such as `APPROVED`. */
  state: Schema.optionalKey(Schema.String),
  /** The file that a review comment is on. */
  path: Schema.optionalKey(Schema.String),
  /** The entry's text from `offset`. */
  text: Schema.String,
  /** The position of `text` in the entry's text, in UTF-16 code units. */
  offset: Count,
  /** The length of the entry's text, in UTF-16 code units. */
  length: Count,
}) {}

/**
 * An Item as polling last stored it, with a page of its entries: the body, then comments and
 * reviews by time, then review comments by thread.
 */
export class ItemView extends Schema.Class<
  ItemView,
  Brand.Brand<"@usine/orchestrator/operator/item/view/ItemView">
>("@usine/orchestrator/ItemView")({
  /** The stored item identity, including its stream and repository. */
  itemKey: ItemKey,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** Whether the item is an issue or pull request. */
  kind: Schema.Literals(["issue", "pr"]),
  /** The GitHub item number within its repository. */
  number: ItemNumber,
  /** The last polled GitHub title. */
  title: Schema.String,
  /** The GitHub URL for the item. */
  url: Schema.NonEmptyString,
  /** The last polled issue or pull request state used for lane placement. */
  state: LaneItemState,
  /** The last polled labels. */
  labels: Schema.Array(GitHubLabelName),
  /** The author's GitHub login, or null for a deleted account. */
  author: Schema.NullOr(Schema.String),
  /** The entries of this page, in order. */
  entries: Schema.Array(ItemEntryView),
  /** The number of stored entries. */
  entriesTotal: Count,
  /**
   * The comments, reviews, and review comments on GitHub that polling doesn't store: it keeps the
   * latest 20 comments and reviews, and the first 10 comments of the first 50 review threads.
   */
  omitted: Count,
  /** Where the next page starts, or null after the last entry. */
  next: Schema.NullOr(ItemEntryCursor),
}) {}
