import { useQuery } from "@tanstack/react-query";
import type { TaskIdentityView, NavigationView } from "@usine/api/overview";
import { Array as EffectArray, Option } from "effect";
import { overviewQuery } from "~/lib/overview";
import type { ItemRef } from "~/components/item/mark";

/** An item with its title, as Board cards and Task views list them. */
export interface TitledItem extends ItemRef {
  readonly title: string;
}

/** The item that names a Task, and the Task's other pull requests. */
export interface TaskIdentity {
  /** The earliest issue, else the earliest pull request; its title is the Task's title. */
  readonly origin: TitledItem;
  /** The pull requests other than `origin`, by number. */
  readonly pullRequests: ReadonlyArray<TitledItem>;
}

const byNumber = (a: TitledItem, b: TitledItem) => a.number - b.number;

/** Returns the identity of a Task from its items, in any order. */
export const taskIdentity = (
  items: EffectArray.NonEmptyReadonlyArray<TitledItem>,
): TaskIdentity => {
  const sorted = [...items].sort(byNumber);
  const origin = sorted.find(({ kind }) => kind === "issue") ?? sorted[0] ?? items[0];
  return {
    origin,
    pullRequests: sorted.filter(({ kind, number }) => kind === "pr" && number !== origin.number),
  };
};

/** Returns the identity of a Board card's Task. */
export const cardIdentity = (
  card: Pick<TaskIdentityView, "items" | "kind" | "number" | "title" | "url" | "state">,
): TaskIdentity =>
  taskIdentity(EffectArray.isReadonlyArrayNonEmpty(card.items) ? card.items : [card]);

/** Returns the identity of the Task that has the item `itemKey`, if navigation lists it. */
export const taskCard = (
  overview: NavigationView | undefined,
  itemKey: string,
): Option.Option<TaskIdentityView> =>
  Option.fromNullishOr(
    overview?.identities.find((card) => card.items.some((member) => member.itemKey === itemKey)),
  );

/** Returns the identity of the Task that has `item`, from navigation if it lists the Task, else of `item` alone. */
export const itemIdentity = (
  overview: NavigationView | undefined,
  item: TitledItem & { readonly itemKey: string },
): TaskIdentity =>
  Option.match(taskCard(overview, item.itemKey), {
    onNone: () => taskIdentity([item]),
    onSome: cardIdentity,
  });

/** Returns what navigation shows, or `undefined` until it loads. */
export const useOverview = (): NavigationView | undefined => useQuery(overviewQuery()).data;

/** Returns the pull request number in a GitHub pull request URL. */
const pullRequestNumber = (url: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(/\/pull\/(\d+)/u.exec(url)?.[1]), Number);

/**
 * Returns the pull request at `url` with its kind and state from `members` if one has its number,
 * else with an unknown state.
 */
export const pullRequestAt = (
  url: string,
  members: ReadonlyArray<ItemRef>,
): Option.Option<ItemRef> =>
  Option.map(
    pullRequestNumber(url),
    (number): ItemRef =>
      members.find((member) => member.number === number) ?? {
        kind: "pr",
        number,
        url,
        state: null,
      },
  );
