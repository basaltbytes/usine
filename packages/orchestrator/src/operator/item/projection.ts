import type { RepositoryName } from "@usine/core/repository";
import type { ItemProjection } from "@usine/engine/item-projection";
import { Option, Schema } from "effect";
import type { ProjectedItem } from "../../board/items.ts";
import { fillText, jsonBytes } from "../page.ts";
import { Count, ItemEntryKind, ItemEntryCursor, ItemEntryView, ItemView } from "@usine/api/task";

const Author = Schema.NullOr(Schema.Struct({ login: Schema.String }));

const Connection = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ totalCount: Count, nodes: Schema.Array(node) }).pipe(
    Schema.NullOr,
    Schema.optionalKey,
  );

// The fields read here exist in every stored payload slice, old or new, so the read stays lenient.
const ItemText = Schema.Struct({
  body: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  author: Schema.optionalKey(Author),
  createdAt: Schema.optionalKey(Schema.String),
  comments: Connection(
    Schema.Struct({ author: Author, body: Schema.String, createdAt: Schema.String }),
  ),
  reviews: Connection(
    Schema.Struct({
      author: Author,
      state: Schema.String,
      body: Schema.String,
      submittedAt: Schema.NullOr(Schema.String),
    }),
  ),
  reviewThreads: Connection(
    Schema.Struct({
      path: Schema.String,
      comments: Schema.Struct({
        totalCount: Count,
        nodes: Schema.Array(Schema.Struct({ author: Author, body: Schema.String })),
      }),
    }),
  ),
});

type ItemText = typeof ItemText.Type;

const decodeItemText = Schema.decodeUnknownOption(ItemText);

interface Entry {
  readonly kind: ItemEntryKind;
  readonly author: string | null;
  readonly at: string | null;
  readonly state?: string;
  readonly path?: string;
  readonly text: string;
}

const login = (author: typeof Author.Type | undefined) => author?.login ?? null;

/** Returns the entries of `text` in reading order, and how many GitHub has that it leaves out. */
const entriesOf = (text: ItemText) => {
  const comments = text.comments ?? { totalCount: 0, nodes: [] };
  const reviews = text.reviews ?? { totalCount: 0, nodes: [] };
  const threads = text.reviewThreads ?? { totalCount: 0, nodes: [] };
  const dated: ReadonlyArray<Entry> = [
    ...comments.nodes.map((comment): Entry => ({
      kind: "comment",
      author: login(comment.author),
      at: comment.createdAt,
      text: comment.body,
    })),
    ...reviews.nodes.map((review): Entry => ({
      kind: "review",
      author: login(review.author),
      at: review.submittedAt,
      state: review.state,
      text: review.body,
    })),
  ];
  const entries: ReadonlyArray<Entry> = [
    {
      kind: "body",
      author: login(text.author),
      at: text.createdAt ?? null,
      text: text.body ?? "",
    },
    // A review without a submission time is pending, so it goes last.
    ...[...dated].sort((left, right) =>
      left.at === null || right.at === null
        ? Number(left.at === null) - Number(right.at === null)
        : left.at.localeCompare(right.at),
    ),
    ...threads.nodes.flatMap(({ path, comments }) =>
      comments.nodes.map((comment): Entry => ({
        kind: "review-comment",
        author: login(comment.author),
        at: null,
        path,
        text: comment.body,
      })),
    ),
  ];
  const omitted =
    comments.totalCount -
    comments.nodes.length +
    reviews.totalCount -
    reviews.nodes.length +
    threads.totalCount -
    threads.nodes.length +
    threads.nodes.reduce(
      (count, { comments }) => count + comments.totalCount - comments.nodes.length,
      0,
    );
  return { entries, omitted: Math.max(0, omitted) };
};

/**
 * Returns the stored Item as a view with the page of its entries from `cursor`. A page holds as
 * many whole or partial entries as fit `PAGE_BYTES` of JSON; an entry that doesn't fit is cut, and
 * `next` points into it.
 */
export const itemPage = (
  repository: RepositoryName,
  stored: ItemProjection,
  projected: ProjectedItem,
  cursor: ItemEntryCursor,
): ItemView => {
  const text = decodeItemText(stored.payload);
  const { entries, omitted } = Option.match(text, {
    onNone: () => ({ entries: [], omitted: 0 }),
    onSome: entriesOf,
  });
  const view = (page: ReadonlyArray<ItemEntryView>, next: ItemEntryCursor | null) =>
    ItemView.make({
      itemKey: projected.itemKey,
      repository,
      kind: projected.kind,
      number: projected.number,
      title: projected.title,
      url: projected.url,
      state: projected.state,
      labels: projected.labels,
      author: Option.match(text, { onNone: () => null, onSome: ({ author }) => login(author) }),
      entries: page,
      entriesTotal: entries.length,
      omitted,
      next,
    });
  const widest = ItemEntryCursor.make({
    entry: entries.length,
    offset: Math.max(0, ...entries.map(({ text }) => text.length)),
  });
  const filled = fillText(
    entries.slice(cursor.entry).map((entry, index) => ({
      text: entry.text,
      view: (part: string, offset: number) =>
        ItemEntryView.make({
          entry: cursor.entry + index,
          ...entry,
          text: part,
          offset,
          length: entry.text.length,
        }),
    })),
    cursor.offset,
    jsonBytes(view([], widest)),
    false,
  );
  return view(
    filled.views,
    filled.next === null
      ? null
      : ItemEntryCursor.make({
          entry: cursor.entry + filled.next.index,
          offset: filled.next.offset,
        }),
  );
};
