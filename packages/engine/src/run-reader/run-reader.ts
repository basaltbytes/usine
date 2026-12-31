import { TranscriptCodec } from "../store/transcript/codec.ts";
import {
  Array as EffectArray,
  Context,
  type DateTime,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import { PoolRateLimitsUpdated } from "@usine/core/agent/session";
import { and, asc, eq, ne, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { jsonExtract, startsWith } from "../database/dialect.ts";
import { events as storedEvents, runs, triggerEvents } from "../database/schema.ts";
import type { DedupKey } from "@usine/core/event";
import type { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { type IssueNumber, ItemKey } from "@usine/core/item";
import { ReadSnapshot, RunDatabase } from "../database/database.ts";
import { latestPoolRateLimits } from "./pool-rate-limits.ts";
import {
  CiFixRun,
  type LoopSighting,
  ProjectionRevision,
  type RunEvent,
  RunEvidence,
  RunSnapshot,
  RunSummary,
  BoardRunHistory,
  type WorkerAttempts,
} from "./model.ts";
import { TranscriptAllQuery, TranscriptEntry, TranscriptQuery } from "../transcript.ts";
import type { RunStoreError } from "../engine/error.ts";
import { persistence } from "../store/codec.ts";
import { ciFixDedupKeyPrefix } from "../engine/submission.ts";
import { leftoverQueries } from "../store/queries/leftovers.ts";
import { loopItemQueries } from "../store/queries/loop-items.ts";
import { runQueries } from "../store/queries/runs.ts";
import { summaryQueries } from "../store/queries/summaries.ts";
import { transcriptQueries } from "../store/transcript/queries.ts";

// Each source binds two parameters, so a read stays under 100 bound parameters, the cap that some
// SQLite hosts set.
const CI_FIX_SOURCES_PER_READ = 48;

const makeRunReader = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const codec = yield* TranscriptCodec;
  const summaryReads = summaryQueries(database);
  const runReads = runQueries(database);
  const transcriptReads = transcriptQueries(database, codec);
  const loopItemReads = loopItemQueries(database);
  const snapshot = yield* ReadSnapshot;

  const inspect = Effect.fn("RunReader.inspect")((runId: RunId) =>
    snapshot.run(database, runReads.snapshot(runId)).pipe(persistence("read run")),
  );
  const openingRuns = Effect.fn("RunReader.openingRuns")(function* (
    repository: RepositoryName,
    issueNumbers: ReadonlyArray<IssueNumber>,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, issues: issueNumbers.length });
    const opening = yield* snapshot
      .run(database, summaryReads.openingRunSummaries(repository, issueNumbers))
      .pipe(persistence("read the runs that opened issues"));
    yield* Effect.logDebug("Read the runs that opened issues", {
      repository,
      issues: issueNumbers.length,
      opened: opening.size,
    });
    return opening;
  });
  const runForEvent = Effect.fn("RunReader.runForEvent")(function* (dedupKey: DedupKey) {
    yield* Effect.annotateCurrentSpan({ dedupKey });
    const rows = yield* database
      .select({ runId: runs.runId })
      .from(storedEvents)
      .innerJoin(runs, eq(runs.eventId, storedEvents.eventId))
      .where(eq(storedEvents.dedupKey, dedupKey))
      .execute();
    const decoded = yield* Schema.decodeEffect(Schema.Array(Schema.Struct({ runId: RunId })))(rows);
    const run = Option.fromNullishOr(decoded[0]);
    yield* Effect.logDebug("Read the run admitted for an event", { dedupKey, run });
    return Option.map(run, ({ runId }) => runId);
  }, persistence("read the run admitted for an event"));
  const ciFixRuns = Effect.fn("RunReader.ciFixRuns")(function* (
    sourceRunIds: ReadonlyArray<RunId>,
  ) {
    yield* Effect.annotateCurrentSpan({ sourceRunIds });
    const sources = [...new Set(sourceRunIds)].map((sourceRunId) => ({
      sourceRunId,
      prefix: ciFixDedupKeyPrefix(sourceRunId),
    }));
    const fixes = new Map<RunId, CiFixRun>();
    const source = alias(storedEvents, "ci_fix_source");
    const state = jsonExtract(runs.stateJson, "$._tag");
    // Each source's fixes are read together, oldest first, so the last row is its newest fix.
    yield* Effect.forEach(
      EffectArray.chunksOf(sources, CI_FIX_SOURCES_PER_READ),
      (chunk) =>
        Effect.gen(function* () {
          const rows = yield* database
            .select({ runId: runs.runId, state, dedupKey: source.dedupKey })
            .from(source)
            .innerJoin(
              triggerEvents,
              or(
                eq(triggerEvents.eventId, source.eventId),
                eq(triggerEvents.reopensEventId, source.eventId),
              ),
            )
            .innerJoin(runs, eq(runs.eventId, triggerEvents.eventId))
            .where(
              and(
                ne(state, "Canceled"),
                or(...chunk.map(({ prefix }) => startsWith(source.dedupKey, prefix))),
              ),
            )
            .orderBy(asc(runs.openedAt), asc(runs.runId))
            .execute();
          const decoded = yield* Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                runId: RunId,
                state: CiFixRun.fields.state,
                dedupKey: Schema.String,
              }),
            ),
          )(rows);
          for (const { runId, state, dedupKey } of decoded) {
            const match = chunk.find(({ prefix }) => dedupKey.startsWith(prefix));
            if (match !== undefined) fixes.set(match.sourceRunId, CiFixRun.make({ runId, state }));
          }
        }),
      { discard: true },
    );
    yield* Effect.logDebug("Read the CI fix runs of source runs", {
      sourceRunIds: sourceRunIds.length,
      fixRuns: fixes.size,
    });
    return fixes;
  }, persistence("read the CI fix runs of source runs"));
  const evidence = Effect.fn("RunReader.evidence")(function* (runId: RunId) {
    yield* Effect.annotateCurrentSpan({ runId });
    const evidence = yield* snapshot
      .run(
        database,
        Effect.gen(function* () {
          const snapshot = yield* runReads.snapshot(runId);
          const transcripts = yield* Effect.forEach(snapshot.attempts, ({ id }) =>
            transcriptReads.transcript(TranscriptAllQuery.make({ attemptId: id })),
          );
          return RunEvidence.make({
            snapshot,
            transcript: transcripts.flat().sort((left, right) => left.sequence - right.sequence),
          });
        }),
      )
      .pipe(persistence("read run evidence"));
    yield* Effect.logDebug("Run evidence read", {
      runId,
      attempts: evidence.snapshot.attempts.length,
      transcriptRows: evidence.transcript.length,
    });
    return evidence;
  });
  const summary = Effect.fn("RunReader.summary")(function* (runId: RunId) {
    yield* Effect.annotateCurrentSpan({ runId });
    const summary = yield* snapshot
      .run(database, summaryReads.runSummary(runId))
      .pipe(persistence("read run summary"));
    yield* Effect.logDebug("Read run summary", { runId, state: summary.run.state._tag });
    return summary;
  });
  const list = Effect.fn("RunReader.list")(function* (options: { readonly closedLimit: number }) {
    yield* Effect.annotateCurrentSpan({ closedLimit: options.closedLimit });
    const summaries = yield* snapshot
      .run(database, summaryReads.runSummaries(options.closedLimit))
      .pipe(persistence("list runs"));
    yield* Effect.logDebug("Read run list", {
      closedLimit: options.closedLimit,
      runs: summaries.length,
    });
    return summaries;
  });
  const closed = Effect.fn("RunReader.closed")(function* (options: {
    readonly limit: number;
    readonly repositories?: ReadonlyArray<RepositoryName>;
  }) {
    yield* Effect.annotateCurrentSpan({
      limit: options.limit,
      repositories: options.repositories ?? "all",
    });
    const summaries = yield* snapshot
      .run(database, summaryReads.closedRunSummaries(options.limit, options.repositories))
      .pipe(persistence("list closed runs"));
    yield* Effect.logDebug("Read closed runs", {
      limit: options.limit,
      repositories: options.repositories ?? "all",
      runs: summaries.length,
    });
    return summaries;
  });
  const closedSince = Effect.fn("RunReader.closedSince")(function* (
    since: Option.Option<DateTime.Utc>,
  ) {
    yield* Effect.annotateCurrentSpan({ since });
    const summaries = yield* snapshot
      .run(database, summaryReads.closedRunSummariesSince(since))
      .pipe(persistence("list runs closed since a time"));
    yield* Effect.logDebug("Read runs closed since a time", { since, runs: summaries.length });
    return summaries;
  });
  const revision = Effect.suspend(() =>
    summaryReads.revision().pipe(persistence("read projection revision")),
  ).pipe(Effect.withSpan("RunReader.revision"));
  const forItems = Effect.fn("RunReader.forItems")(function* (itemKeys: ReadonlyArray<ItemKey>) {
    yield* Effect.annotateCurrentSpan({ itemKeys });
    const summaries = yield* snapshot
      .run(database, summaryReads.itemRunSummaries(itemKeys))
      .pipe(persistence("read item run histories"));
    yield* Effect.logDebug("Read item run histories", { itemKeys, runs: summaries.length });
    return summaries;
  });
  const board = Effect.fn("RunReader.board")(function* (
    itemKeys: ReadonlyArray<ItemKey>,
    attentionRunIds: ReadonlyArray<RunId>,
  ) {
    yield* Effect.annotateCurrentSpan({ itemKeys, attentionRunIds });
    return yield* snapshot
      .run(database, summaryReads.boardRunSummaries(itemKeys, attentionRunIds))
      .pipe(persistence("read current board runs and history totals"));
  });
  const events = Effect.fn("RunReader.events")((runIds: ReadonlyArray<RunId>) =>
    summaryReads.runEvents(runIds).pipe(persistence("read the events of runs")),
  );
  const transcript = Effect.fn("RunReader.transcript")((query: TranscriptQuery) =>
    snapshot
      .run(database, transcriptReads.transcript(query))
      .pipe(persistence("read attempt transcript")),
  );
  const attemptsByWorker = Effect.suspend(() =>
    leftoverQueries(database).attemptCountsByWorker().pipe(persistence("count attempts by worker")),
  ).pipe(Effect.withSpan("RunReader.attemptsByWorker"));
  const sightings = Effect.fn("RunReader.sightings")((itemKeys: ReadonlyArray<ItemKey>) =>
    loopItemReads.sightings(itemKeys).pipe(persistence("read loop sightings")),
  );

  return {
    inspect,
    openingRuns,
    summary,
    runForEvent,
    ciFixRuns,
    evidence,
    list,
    closed,
    closedSince,
    forItems,
    board,
    events,
    revision,
    transcript,
    latestPoolRateLimits: latestPoolRateLimits(database),
    attemptsByWorker,
    sightings,
  } as const;
});

/**
 * Reads saved run state and transcripts without starting or recovering execution.
 * Each summary read returns run state, attempts, and board aggregates from one snapshot.
 */
export class RunReader extends Context.Service<
  RunReader,
  {
    /**
     * Returns the Run that opened each issue of `issueNumbers` in `repository`, by issue number,
     * without prompts, results, or comments. An issue that no Run opened is absent.
     */
    readonly openingRuns: (
      repository: RepositoryName,
      issueNumbers: ReadonlyArray<IssueNumber>,
    ) => Effect.Effect<ReadonlyMap<IssueNumber, RunSummary>, RunStoreError>;
    /** Returns the Run's state, effective task and Agent, Step result, and Attempt history. */
    readonly inspect: (runId: RunId) => Effect.Effect<RunSnapshot, RunStoreError>;
    /** Returns polling metadata for one run without prompts, results, or comments. */
    readonly summary: (runId: RunId) => Effect.Effect<RunSummary, RunStoreError>;
    /** Returns the admitted run, or `None` if the event has no run. */
    readonly runForEvent: (
      dedupKey: DedupKey,
    ) => Effect.Effect<Option.Option<RunId>, RunStoreError>;
    /**
     * Returns the CI fix Run admitted for each source Run's failed head, with its state, keyed by
     * source Run. A reopening or run-again of a fix Event counts as a fix. Source Runs without an
     * admitted fix are absent; canceled fixes, including revoked fixes, are excluded. A source Run
     * with several eligible fixes maps to the newest by open time, then by Run ID.
     */
    readonly ciFixRuns: (
      sourceRunIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyMap<RunId, CiFixRun>, RunStoreError>;
    /** Returns a Run snapshot and all its transcript entries, in append order, from one snapshot. */
    readonly evidence: (runId: RunId) => Effect.Effect<RunEvidence, RunStoreError>;
    /** Returns every open Run plus the newest `closedLimit` closed ones and their Attempts from one snapshot, newest first. */
    readonly list: (options: {
      readonly closedLimit: number;
    }) => Effect.Effect<ReadonlyArray<RunSummary>, RunStoreError>;
    /** Returns the newest closed runs within `repositories`, or all repositories when omitted. */
    readonly closed: (options: {
      readonly limit: number;
      readonly repositories?: ReadonlyArray<RepositoryName>;
    }) => Effect.Effect<ReadonlyArray<RunSummary>, RunStoreError>;
    /**
     * Returns every Run that closed at or after `since`, or every closed Run for `None`, by close
     * time, newest first.
     */
    readonly closedSince: (
      since: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<ReadonlyArray<RunSummary>, RunStoreError>;
    /** Returns every Run for `itemKeys`, newest first, with all their Attempts. */
    readonly forItems: (
      itemKeys: ReadonlyArray<ItemKey>,
    ) => Effect.Effect<ReadonlyArray<RunSummary>, RunStoreError>;
    /** Returns current runs selected in SQL and aggregate history for every selected board item. */
    readonly board: (
      itemKeys: ReadonlyArray<ItemKey>,
      attentionRunIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<BoardRunHistory, RunStoreError>;
    /** Returns the Event each existing Run in `runIds` was opened for, once per Run, in no particular order. */
    readonly events: (
      runIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyArray<RunEvent>, RunStoreError>;
    /** Returns the projection revision. If the row is absent, returns `None`, and every cached projection is stale. */
    readonly revision: Effect.Effect<Option.Option<ProjectionRevision>, RunStoreError>;
    /** Returns the requested part of an Attempt's transcript, in append order. */
    readonly transcript: (
      query: TranscriptQuery,
    ) => Effect.Effect<ReadonlyArray<TranscriptEntry>, RunStoreError>;
    /** Returns the newest stored rate-limit event per pool, by global transcript append order. */
    readonly latestPoolRateLimits: Effect.Effect<
      ReadonlyArray<PoolRateLimitsUpdated>,
      RunStoreError
    >;
    /** Returns the Attempts that startup reconciliation visits, counted per Worker, by Worker name. */
    readonly attemptsByWorker: Effect.Effect<ReadonlyArray<WorkerAttempts>, RunStoreError>;
    /** Returns each Loop's last sighting of the Items in `itemKeys`, one entry per Loop and Item. */
    readonly sightings: (
      itemKeys: ReadonlyArray<ItemKey>,
    ) => Effect.Effect<ReadonlyArray<LoopSighting>, RunStoreError>;
  }
>()("@usine/engine/run-reader/run-reader/RunReader") {
  /** Reads the supplied runtime database without starting run recovery or execution. */
  static readonly layer = Layer.effect(RunReader, makeRunReader);
}

export {
  CiFixRun,
  LoopSighting,
  AttemptSummary,
  ItemRunHistory,
  RunUsageSource,
  BoardRunHistory,
  summarizeRun,
  RunEvent,
  RunEvidence,
  RunSnapshot,
  RunSummary,
  ProjectionRevision,
  WorkerAttempts,
} from "./model.ts";
