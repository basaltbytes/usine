import { AttemptId } from "@usine/core/attempt";
import { CiPolicy, type WorkflowRerun } from "@usine/core/ci";
import { canonicalRepositoryName, type CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { Clock, Effect, Schema } from "effect";
import type { RunDatabaseClient } from "../../database/database.ts";
import { distinctFrom, jsonEach, jsonExtract } from "../../database/dialect.ts";
import { attempts, ciRerunWatches, runs } from "../../database/schema.ts";
import { CiRerunWatch } from "../../engine/ci.ts";

const decodeMatches = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      runId: RunId,
      attemptId: AttemptId,
      timeoutSeconds: CiPolicy.fields.timeoutSeconds,
    }),
  ),
);
const encodeWatch = Schema.encodeEffect(Schema.toType(CiRerunWatch));
const decodeExpiredWatches = Schema.decodeUnknownEffect(Schema.Array(CiRerunWatch));
const decodeWatches = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...CiRerunWatch.fields,
      repository: RepositoryName,
    }),
  ),
);

const latestAttempt = sql`(select ${attempts.attemptId} from ${attempts}
  where ${attempts.runId} = ${runs.runId} order by ${attempts.attemptNumber} desc limit 1)`;

export const rerunQueries = (database: RunDatabaseClient) => {
  const watchCiRerun = Effect.fn("RunStoreQueries.watchCiRerun")(function* (
    { repository, workflowRunId }: WorkflowRerun,
    head: CommitSha,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, workflowRunId, head });
    const now = yield* Clock.currentTimeMillis;
    const runIds = yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const rows = yield* tx
          .select({
            runId: runs.runId,
            attemptId: latestAttempt,
            timeoutSeconds: jsonExtract(runs.stateJson, "$.unfinishedCi.timeoutSeconds").mapWith(
              Number,
            ),
          })
          .from(runs)
          .where(
            and(
              eq(jsonExtract(runs.stateJson, "$._tag"), "Failed"),
              sql`lower(${runs.repository}) = ${canonicalRepositoryName(repository)}`,
              eq(jsonExtract(runs.stateJson, "$.unfinishedCi.head"), head),
              sql`${workflowRunId} in (select value from ${jsonEach(runs.stateJson, "$.incompleteWorkflowRunIds")})`,
              distinctFrom(runs.resolvedFailureAttemptId, latestAttempt),
            ),
          )
          .execute();
        const matches = yield* decodeMatches(rows);
        for (const { runId, attemptId, timeoutSeconds } of matches) {
          const watch = yield* encodeWatch({
            runId,
            attemptId,
            deadline: now + 1000 * timeoutSeconds,
          });
          yield* tx
            .insert(ciRerunWatches)
            .values(watch)
            .onConflictDoUpdate({ target: ciRerunWatches.runId, set: watch })
            .execute();
        }
        return matches.map(({ runId }) => runId);
      }),
    );
    yield* Effect.logInfo("Registered CI waits for the workflow rerun", {
      repository,
      workflowRunId,
      head,
      runIds,
    });
  });

  const expireCiRerunWatches = Effect.fn("RunStoreQueries.expireCiRerunWatches")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const pastDeadline = lt(ciRerunWatches.deadline, now);
    const expired = yield* database
      .select({ runId: ciRerunWatches.runId })
      .from(ciRerunWatches)
      .where(pastDeadline)
      .limit(1)
      .execute();
    if (expired.length === 0) return [];
    const removed = yield* database
      .delete(ciRerunWatches)
      .where(pastDeadline)
      .returning()
      .execute();
    return yield* decodeExpiredWatches(removed);
  });

  const rerunWatches = Effect.fn("RunStoreQueries.rerunWatches")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* database
      .select({
        runId: ciRerunWatches.runId,
        attemptId: ciRerunWatches.attemptId,
        deadline: ciRerunWatches.deadline,
        repository: runs.repository,
      })
      .from(ciRerunWatches)
      .innerJoin(runs, eq(runs.runId, ciRerunWatches.runId))
      .where(gte(ciRerunWatches.deadline, now))
      .execute();
    return yield* decodeWatches(rows);
  });

  return { watchCiRerun, expireCiRerunWatches, rerunWatches };
};
