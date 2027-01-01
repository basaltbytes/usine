import { catalog } from "@usine/agents/harness";
import { BillingPools, declaredPool, type PoolDescriptor } from "@usine/core/agent/pool";
import {
  sessionPool,
  type SessionTokensUpdated,
  TokenCount,
  UsdAmount,
} from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import type { RunStoreError } from "@usine/engine/engine";
import { RunReader, type RunUsageSource } from "@usine/engine/run-reader";
import { type TranscriptEntry, TranscriptUsageQuery } from "@usine/engine/transcript";
import { Context, Effect, Layer, Option } from "effect";
import { PoolUsageView, RunUsageView, SessionUsageView } from "@usine/api/run";
import { sessionView } from "@usine/api/session";
import { poolGroups, priced } from "./projection.ts";

/** Returns the harness's price, or for a Codex session, the OpenAI table's price of its breakdown. */
const sessionPrice = ({
  session,
  costUsd,
  breakdown,
  longContext,
}: SessionTokensUpdated): Option.Option<UsdAmount> =>
  Option.orElse(costUsd, () =>
    Option.flatMap(catalog.get(session.brain.harness), (descriptor) =>
      Option.flatMap(breakdown, (tokens) =>
        descriptor.price(session.brain.model, tokens, longContext),
      ),
    ),
  );

interface RunUsage {
  readonly view: RunUsageView;
  /** The models of Codex sessions with a token breakdown that the OpenAI price table lacks. */
  readonly unknownModels: ReadonlySet<string>;
}

/**
 * Sums a Run's token reports per pool of `pools` and for the Run, using each session's highest
 * report because reports are cumulative.
 */
const runUsage = (
  pools: ReadonlyArray<PoolDescriptor>,
  reports: ReadonlyArray<TranscriptEntry>,
): RunUsage => {
  const highest = new Map<string, { attemptId: AttemptId; report: SessionTokensUpdated }>();
  for (const { attemptId, envelope } of reports) {
    const payload = envelope.payload;
    if (payload._tag !== "SessionEvent" || payload.event._tag !== "SessionTokensUpdated") continue;
    const key = `${attemptId} ${payload.event.session.id}`;
    const previous = highest.get(key);
    if (previous !== undefined && previous.report.totalTokens >= payload.event.totalTokens)
      continue;
    highest.set(key, { attemptId, report: payload.event });
  }
  const latest = [...highest.values()].map((entry) => ({
    ...entry,
    price: sessionPrice(entry.report),
  }));
  const sessions = latest.map(({ attemptId, report, price }) => {
    const pool = sessionPool(report.session);
    return SessionUsageView.make({
      attemptId,
      session: sessionView(report.session),
      pool,
      tokens: report.totalTokens,
      cost: priced(declaredPool(pools, pool), price),
    });
  });
  const unknownModels = new Set(
    latest.flatMap(({ report, price }) =>
      Option.isNone(price) &&
      Option.exists(catalog.get(report.session.brain.harness), (descriptor) =>
        Option.isSome(descriptor.prices),
      ) &&
      Option.isSome(report.breakdown)
        ? [report.session.brain.model]
        : [],
    ),
  );
  const poolUsage = poolGroups(pools, sessions).map(({ pool, members }) => {
    const costs = members.flatMap(({ cost }) => (cost === null ? [] : [cost.usd]));
    return PoolUsageView.make({
      pool: pool.id,
      label: pool.label,
      tokens: TokenCount.make(members.reduce((sum, { tokens }) => sum + tokens, 0)),
      cost: priced(
        pool,
        costs.length === members.length
          ? Option.some(UsdAmount.make(costs.reduce((sum, usd) => sum + usd, 0)))
          : Option.none(),
      ),
    });
  });
  return {
    view: RunUsageView.make({
      tokens: TokenCount.make(sessions.reduce((sum, { tokens }) => sum + tokens, 0)),
      pools: poolUsage,
      sessions,
    }),
    unknownModels,
  };
};

const makeRunUsageReader = Effect.gen(function* () {
  const runs = yield* RunReader;
  const ended = yield* Effect.sync(() => new Map<AttemptId, ReadonlyArray<TranscriptEntry>>());
  const loggedModels = yield* Effect.sync(() => new Set<string>());
  const pools = yield* BillingPools;

  const attemptReports = Effect.fn("RunUsageReader.attemptReports")(function* (
    attempt: RunUsageSource["attempts"][number],
  ) {
    const cached = ended.get(attempt.id);
    if (cached !== undefined) return { reports: cached, read: false };
    const reports = yield* runs.transcript(TranscriptUsageQuery.make({ attemptId: attempt.id }));
    if (attempt.ended) ended.set(attempt.id, reports);
    return { reports, read: true };
  });

  const read = Effect.fn("RunUsageReader.read")(function* (snapshot: RunUsageSource) {
    yield* Effect.annotateCurrentSpan({ runId: snapshot.run.id });
    const attempts = yield* Effect.forEach(snapshot.attempts, attemptReports, { concurrency: 4 });
    const { view: usage, unknownModels } = runUsage(
      pools,
      attempts.flatMap(({ reports }) => reports),
    );
    for (const model of unknownModels) {
      if (loggedModels.has(model)) continue;
      loggedModels.add(model);
      yield* Effect.logWarning(
        "The OpenAI price table has no rates for a Codex model, so its sessions have no cost",
        { model, runId: snapshot.run.id },
      );
    }
    yield* Effect.logDebug("Read Run usage", {
      runId: snapshot.run.id,
      sessions: usage.sessions.length,
      tokens: usage.tokens,
      attemptsRead: attempts.filter(({ read: queried }) => queried).length,
      attemptsCached: attempts.filter(({ read: queried }) => !queried).length,
    });
    return usage;
  });

  return { read };
});

/**
 * Reads a Run's usage from each session's highest token report. Caches the reports of Attempts with
 * an outcome and rereads running Attempts on every call. Logs one warning per Codex model that the
 * OpenAI price table lacks.
 */
export class RunUsageReader extends Context.Service<
  RunUsageReader,
  { readonly read: (run: RunUsageSource) => Effect.Effect<RunUsageView, RunStoreError> }
>()("@usine/orchestrator/operator/usage/usage/RunUsageReader") {
  static readonly layer = Layer.effect(RunUsageReader, makeRunUsageReader);
}
