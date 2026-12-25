import type { AgentName } from "@usine/core/agent";
import type { AttemptId } from "@usine/core/attempt";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { inArray } from "drizzle-orm";
import { Context, DateTime, Effect, type Option } from "effect";
import type { ActivityDraft } from "../activity/model.ts";
import { type BoardMoveRecord, BoardMoves } from "../board-moves/board-moves.ts";
import type { RunDatabaseClient } from "../database/database.ts";
import { attempts } from "../database/schema.ts";
import { EffectApplications } from "../effects/applications.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import type { ItemProjection } from "./model.ts";

/**
 * Labels that usine asked GitHub to change on an item, at the time before it sent the first
 * request. GitHub accepted the change of an effect. A board move is here whatever its `answer`,
 * because a refused one can still have changed some of its labels.
 */
export interface LabelWrite {
  readonly at: DateTime.Utc;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  /** A member's move on the board, or the loop effect of an agent's run. */
  readonly cause:
    | { readonly _tag: "BoardMove"; readonly move: BoardMoveRecord }
    | {
        readonly _tag: "Effect";
        readonly run: RunId;
        readonly loop: LoopName;
        readonly agent: AgentName;
      };
}

/** A stored item before and after one observation of its source. */
export interface ItemObservation {
  /** `None` for an item that usine didn't store before. */
  readonly previous: Option.Option<ItemProjection>;
  readonly current: ItemProjection;
  /** Returns the label writes of usine on the item at or after `since`, oldest first. */
  readonly labelWrites: (
    since: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<LabelWrite>, EnginePersistenceError>;
}

/** An event of the observed item, whose repository and key the writer adds. */
export type ItemEvent = Omit<ActivityDraft, "repository" | "itemKey">;

/**
 * Tells what happened to an item between two observations, for the activity log. The source's
 * plugin knows its payloads and the engine doesn't, so without an implementation the log has no
 * entries of items.
 */
export const ItemActivity = Context.Reference<{
  /**
   * Reads what the comparison needs from outside the store, before the transaction opens. The
   * returned function runs in the transaction that stores the item, so it must only read the store.
   * It can't fail: an item that it can't compare gets no entries.
   */
  readonly prepare: (
    item: ItemProjection,
  ) => Effect.Effect<
    (
      observation: ItemObservation,
    ) => Effect.Effect<ReadonlyArray<ItemEvent>, EnginePersistenceError>
  >;
}>("@usine/engine/ItemActivity", {
  defaultValue: () => ({ prepare: () => Effect.succeed(() => Effect.succeed([])) }),
});

/** Returns the reader of usine's own label writes, from its board moves and applied effects. */
export const labelWritesReader = Effect.fn("ItemActivity.labelWritesReader")(function* (
  database: RunDatabaseClient,
) {
  const moves = yield* BoardMoves;
  const effects = yield* EffectApplications;

  const agentsOf = Effect.fn("ItemActivity.agentsOf")(function* (ids: ReadonlyArray<AttemptId>) {
    if (ids.length === 0) return new Map<AttemptId, AgentName>();
    const rows = yield* database
      .select({ attemptId: attempts.attemptId, agent: attempts.agent })
      .from(attempts)
      .where(inArray(attempts.attemptId, [...ids]))
      .execute();
    return new Map(rows.map(({ attemptId, agent }) => [attemptId, agent]));
  });

  return Effect.fn("ItemActivity.labelWrites")(
    function* (itemKey: ItemKey, since: DateTime.Utc) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const moved = yield* moves.onItem(itemKey, since);
      // Until GitHub accepts a change, someone else can be the one who changed the label.
      const applied = (yield* effects.onItem(itemKey, since)).filter(
        ({ state }) => state === "applied" || state === "reverted",
      );
      const agents = yield* agentsOf(applied.map(({ attemptId }) => attemptId));
      return [
        ...moved.map((move): LabelWrite => ({
          at: move.at,
          added: move.added,
          removed: move.removed,
          cause: { _tag: "BoardMove", move },
        })),
        ...applied.flatMap(({ at, added, removed, attemptId, runId, loop }): Array<LabelWrite> => {
          const agent = agents.get(attemptId);
          return agent === undefined
            ? []
            : [{ at, added, removed, cause: { _tag: "Effect", run: runId, loop, agent } }];
        }),
      ].sort((left, right) => DateTime.Order(left.at, right.at));
    },
    Effect.mapError((cause) =>
      EnginePersistenceError.make({ operation: "read usine's label changes", cause }),
    ),
  );
});
