import { ChangeBus } from "@usine/core/changes";
import type { ItemKey } from "@usine/core/item";
import { asc, inArray } from "drizzle-orm";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { mergedOnceKey } from "../activity/model.ts";
import { activityWrites } from "../activity/queries.ts";
import { RunDatabase } from "../database/database.ts";
import { pullRequestMerges } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { changeTransaction } from "../store/changes.ts";
import { encodeDateTime } from "../store/codec.ts";
import { PullRequestMergeRecord } from "./model.ts";

const MergeRow = Schema.Struct({
  ...PullRequestMergeRecord.fields,
  mergedAt: Schema.DateTimeUtcFromString,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(MergeRow));

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

const makePullRequestMerges = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  return {
    record: Effect.fn("PullRequestMerges.record")(function* (merge: PullRequestMergeRecord) {
      yield* Effect.annotateCurrentSpan({
        repository: merge.repository,
        itemKey: merge.itemKey,
        commit: merge.commit,
      });
      yield* changeTransaction(
        database,
        bus,
      )((transaction, record) =>
        Effect.gen(function* () {
          yield* transaction
            .insert(pullRequestMerges)
            .values({
              repository: merge.repository,
              itemKey: merge.itemKey,
              pullRequest: merge.pullRequest,
              head: merge.head,
              commit: merge.commit,
              method: merge.method,
              mergedBy: merge.mergedBy,
              mergedAt: encodeDateTime(merge.mergedAt),
            })
            .execute();
          yield* activityWrites(transaction, record).append({
            event: { type: "item.merged", details: {} },
            at: merge.mergedAt,
            actor: Option.some({ kind: "member", name: merge.mergedBy }),
            repository: Option.some(merge.repository),
            itemKey: Option.some(merge.itemKey),
            run: Option.none(),
            loop: Option.none(),
            onceKey: mergedOnceKey(merge.itemKey),
          });
        }),
      );
      yield* Effect.logDebug("Recorded a pull request merge", {
        repository: merge.repository,
        pullRequest: merge.pullRequest,
        commit: merge.commit,
        mergedBy: merge.mergedBy,
      });
    }, persistence("record pull request merge")),
    forItems: Effect.fn("PullRequestMerges.forItems")(function* (itemKeys: ReadonlyArray<ItemKey>) {
      yield* Effect.annotateCurrentSpan({ items: itemKeys.length });
      if (itemKeys.length === 0) return [];
      const rows = yield* database
        .select({
          repository: pullRequestMerges.repository,
          itemKey: pullRequestMerges.itemKey,
          pullRequest: pullRequestMerges.pullRequest,
          head: pullRequestMerges.head,
          commit: pullRequestMerges.commit,
          method: pullRequestMerges.method,
          mergedBy: pullRequestMerges.mergedBy,
          mergedAt: pullRequestMerges.mergedAt,
        })
        .from(pullRequestMerges)
        .where(inArray(pullRequestMerges.itemKey, [...itemKeys]))
        .orderBy(asc(pullRequestMerges.mergedAt), asc(pullRequestMerges.mergeId))
        .execute();
      return (yield* decodeRows(rows, { onExcessProperty: "error" })).map((row) =>
        PullRequestMergeRecord.make(row),
      );
    }, persistence("read pull request merges")),
  } as const;
});

/** The service that records the pull requests that members merge through usine. */
export class PullRequestMerges extends Context.Service<
  PullRequestMerges,
  {
    /** Records a merge after GitHub made it. */
    readonly record: (merge: PullRequestMergeRecord) => Effect.Effect<void, EnginePersistenceError>;
    /** Returns the merges of the pull requests `itemKeys`, oldest first. */
    readonly forItems: (
      itemKeys: ReadonlyArray<ItemKey>,
    ) => Effect.Effect<ReadonlyArray<PullRequestMergeRecord>, EnginePersistenceError>;
  }
>()("@usine/engine/pull-request-merges/pull-request-merges/PullRequestMerges") {
  /** Stores merges in the supplied runtime database. */
  static readonly layer = Layer.effect(PullRequestMerges, makePullRequestMerges);
}

export { PullRequestMergeRecord } from "./model.ts";
