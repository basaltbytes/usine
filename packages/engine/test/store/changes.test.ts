import { RepositoryName } from "@usine/core/repository";
import { StreamName, PluginName } from "@usine/core/plugin";
import { jsonKey } from "@usine/core/json-key";
import { InstanceScope } from "@usine/core/access";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import {
  ChangeBus,
  changeBusLayer,
  type ChangeTarget,
  type ScopedChange,
} from "@usine/core/changes";
import { CycleLimit } from "@usine/core/cycle-budget";
import { Event, EventId, DedupKey } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { BillingPool, BillingPools, PoolDescriptor } from "@usine/core/agent/pool";
import {
  AgentSessionId,
  AnswerWaiting,
  AnswerWaitEnded,
  ParentSession,
  PoolRateLimitsUpdated,
  RateLimitsSnapshot,
  RateLimitWindow,
  SessionTokensUpdated,
  TokenCount,
} from "@usine/core/agent/session";
import { TestClock } from "effect/testing";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import {
  Intervention,
  InterventionApplied,
  InterventionState,
  OperatorMessage,
  ParentTarget,
  OutboundEnvelope,
  PROTOCOL_VERSION,
  Sequence,
  Started,
  SessionEvent,
  WorkerResponsive,
  WorkerUnresponsive,
  WORKER_UNRESPONSIVE_PROBES,
} from "@usine/core/attempt/channel";
import { DateTime, Effect, FileSystem, Layer, Option, Result } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  AttentionAcknowledgements,
  AttentionAcknowledgement,
  AttentionKey,
  AttentionRevision,
} from "../../src/attention/attention.ts";
import { CycleBudgets } from "../../src/cycle-budget/cycle-budget.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { Submission } from "../../src/engine/submission.ts";
import {
  ItemProjectionWriter,
  ItemProjection,
  ItemContentHash,
} from "../../src/item-projection/item-projection.ts";
import { RunDatabase } from "../../src/database/database.ts";
import { changeTransaction } from "../../src/store/changes.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission, withRunStore } from "./support.ts";
import { undeclaredPools } from "../support.ts";
import { noGreenLabels } from "./fixtures.ts";

/** A pool that only test code declares, reported one window at a time like the Claude plan. */
const separatePlan = PoolDescriptor.make({
  id: BillingPool.make("separatePlan"),
  label: "Separate plan",
  billing: "plan",
  windows: "separately",
});

/** A pool that only test code declares, reported with both windows at once like the ChatGPT plan. */
const togetherPlan = PoolDescriptor.make({
  id: BillingPool.make("togetherPlan"),
  label: "Together plan",
  billing: "plan",
  windows: "together",
});

it.effect(
  "publishes committed engine, transcript, item, attention and cycle writes once and skips duplicates",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const services = Layer.mergeAll(
        RunStore.layer,
        ItemProjectionWriter.layer,
        AttentionAcknowledgements.layer,
        CycleBudgets.layer,
      ).pipe(
        Layer.provideMerge(localSqliteLayer(directory)),
        Layer.provide(Layer.succeed(BillingPools)([separatePlan, togetherPlan])),
      );
      yield* Effect.gen(function* () {
        const bus = yield* ChangeBus;
        const store = yield* RunStore;
        const start = Submission.make({
          ...lifecycleSubmission,
          cycleLimit: Option.some(CycleLimit.make(1)),
        });
        const run = RunId.make("changes-run");
        const audience = { _tag: "Repository", repository: start.repository } as const;
        const expectWrite = <A, E, R>(
          operation: Effect.Effect<A, E, R>,
          targets: ReadonlyArray<ChangeTarget>,
        ) =>
          Effect.gen(function* () {
            const before = (yield* bus.open).revision;
            const result = yield* operation;
            const after = yield* bus.open;
            assert.strictEqual(after.revision, before + 1);
            const notice = after.history.at(-1);
            assert(notice !== undefined);
            for (const target of targets) assert.deepInclude(notice.changes, { audience, target });
            assert.strictEqual(
              new Set(notice.changes.map((entry) => jsonKey(entry))).size,
              notice.changes.length,
            );
            return result;
          });
        const expectUnchanged = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const before = (yield* bus.open).revision;
            yield* operation;

            assert.strictEqual((yield* bus.open).revision, before);
          });
        const database = yield* RunDatabase;
        const transaction = changeTransaction(database, bus);
        yield* expectUnchanged(
          transaction((_database, record) =>
            record({ audience, target: { kind: "run", id: "rolled-back" } }).pipe(
              Effect.andThen(Effect.fail("aborted" as const)),
            ),
          ).pipe(Effect.flip),
        );
        const source = RepositoryName.make("acme/source");
        const writer = yield* ItemProjectionWriter;
        yield* writer.upsert(
          ItemProjection.make({
            itemKey: start.itemKey,
            repository: Option.some(source),
            source: PluginName.make("github"),
            stream: StreamName.make("github.issue"),
            ordinal: 7,
            contentHash: ItemContentHash.make("observed"),
            payload: { number: 7 },
          }),
        );
        const target = { kind: "item", id: start.itemKey, repository: source } as const;
        yield* expectWrite(store.recordAndClaim(start, run), [{ kind: "run", id: run }, target]);
        yield* expectUnchanged(store.recordAndClaim(start, run));
        const started = yield* expectWrite(
          store.beginAttempt(run, WorkerName.make("local"), "local", Option.none()),
          [{ kind: "run", id: run }],
        );
        assert(started._tag === "AttemptStarted");
        const attempt = started.execution.attempt;

        const envelope = OutboundEnvelope.make({
          version: PROTOCOL_VERSION,
          attemptId: attempt.id,
          sequence: Sequence.make(1),
          sentAt: yield* DateTime.now,
          payload: Started.make({}),
        });
        const expectTranscript = (
          entry: OutboundEnvelope,
          ...additional: ReadonlyArray<ScopedChange>
        ) =>
          Effect.gen(function* () {
            const before = (yield* bus.open).revision;
            yield* store.appendTranscript("outbound", entry);
            const after = yield* bus.open;
            assert.strictEqual(after.revision, before + 1);
            assert.deepStrictEqual(after.history.at(-1)?.changes, [
              { audience, target: { kind: "attempt", id: attempt.id }, transcript: true },
              { audience, target: { kind: "run", id: run }, transcript: true },
              ...additional,
            ]);
          });
        yield* expectTranscript(envelope);
        yield* expectUnchanged(store.appendTranscript("outbound", envelope));
        const currentNow = yield* DateTime.now;
        const report = PoolRateLimitsUpdated.make({
          session: ParentSession.make({
            id: AgentSessionId.make("pool-session"),
            agent: attempt.agent,
            brain: attempt.brain,
          }),
          pool: separatePlan.id,
          login: Option.none(),
          rateLimits: RateLimitsSnapshot.make({
            limitId: Option.none(),
            limitName: Option.none(),
            secondary: Option.none(),
            primary: Option.some(
              RateLimitWindow.make({
                usedPercent: 90,
                windowDurationMinutes: Option.some(60),
                resetsAt: Option.some(DateTime.add(currentNow, { minutes: 1 })),
              }),
            ),
          }),
        });
        // Each pool reports its primary window, then a report that omits it.
        const reports = [separatePlan.id, togetherPlan.id].flatMap((pool) => [
          PoolRateLimitsUpdated.make({ ...report, pool }),
          PoolRateLimitsUpdated.make({
            ...report,
            pool,
            rateLimits: RateLimitsSnapshot.make({
              ...report.rateLimits,
              primary: Option.none(),
              secondary: report.rateLimits.primary,
            }),
          }),
        ]);
        for (const [index, event] of reports.entries()) {
          yield* expectTranscript(
            OutboundEnvelope.make({
              ...envelope,
              sequence: Sequence.make(index + 2),
              payload: SessionEvent.make({ event }),
            }),
            {
              audience: InstanceScope.make(),
              target: { kind: "attention", id: "instance" },
              transcript: true,
            },
          );
        }
        const beforeReset = (yield* bus.open).revision;
        yield* TestClock.adjust("1 minute");

        // The separate pool keeps its omitted primary window's reset; the together pool cancels it.
        assert.strictEqual((yield* bus.open).revision, beforeReset + 3);

        assert.deepStrictEqual((yield* bus.open).history.at(-1)?.changes, [
          { audience: InstanceScope.make(), target: { kind: "attention", id: "instance" } },
        ]);
        yield* expectWrite(
          store.finishAttempt(
            attempt,
            Result.succeed(StepResult.make({ message: "done", facts: [] })),
            "UnlessUnmatched",
            noGreenLabels,
          ),
          [
            { kind: "attempt", id: attempt.id },
            { kind: "run", id: run },
          ],
        );
        yield* expectUnchanged(
          store.beginAttempt(run, WorkerName.make("local"), "local", Option.none()),
        );
        const next = Submission.make({
          ...start,
          event: Event.make({
            ...start.event,
            id: EventId.make("next-event"),
            dedupKey: DedupKey.make("next-event"),
          }),
        });
        const blocked = yield* expectWrite(store.recordAndClaim(next, RunId.make("blocked")), [
          { kind: "attention", id: "instance" },
          target,
        ]);
        assert(blocked.result._tag === "CycleBlocked");
        yield* expectUnchanged(store.recordAndClaim(next, RunId.make("blocked")));
        const budgets = yield* CycleBudgets;
        const later = Submission.make({
          ...next,
          event: Event.make({
            ...next.event,
            id: EventId.make("later-event"),
            dedupKey: DedupKey.make("later-event"),
          }),
        });
        yield* expectWrite(store.recordAndClaim(later, RunId.make("later-blocked")), [
          { kind: "attention", id: "instance" },
          target,
        ]);
        yield* expectWrite(budgets.close(blocked.result.ask.id, "ItemClosed"), [
          { kind: "attention", id: "instance" },
          target,
        ]);
        yield* expectUnchanged(budgets.close(blocked.result.ask.id, "ItemClosed"));
        const reopened = yield* expectWrite(store.recordAndClaim(next, RunId.make("blocked")), [
          { kind: "attention", id: "instance" },
          target,
        ]);
        assert(reopened.result._tag === "CycleBlocked");
        const answer = Event.make({
          ...start.event,
          id: EventId.make("reset"),
          dedupKey: DedupKey.make("reset"),
        });
        yield* expectWrite(budgets.reset(reopened.result.ask.id, answer), [
          { kind: "attention", id: "instance" },
          target,
        ]);
        yield* expectUnchanged(budgets.reset(reopened.result.ask.id, answer));
        const item = ItemProjection.make({
          itemKey: ItemKey.make("older-linked-pr"),
          repository: Option.some(start.repository),
          ordinal: PullRequestNumber.make(41),
          source: PluginName.make("github"),
          stream: StreamName.make("github.pr"),
          contentHash: ItemContentHash.make("clean"),
          payload: { mergeable: "MERGEABLE", labels: [] },
        });
        yield* expectWrite(writer.upsert(item), [
          { kind: "item", id: item.itemKey, repository: start.repository },
        ]);
        for (const [contentHash, payload] of [
          ["conflicting", { mergeable: "CONFLICTING", labels: [] }],
          ["labelled", { mergeable: "CONFLICTING", labels: ["review"] }],
        ] as const)
          yield* expectWrite(
            writer.upsert(
              ItemProjection.make({
                ...item,
                contentHash: ItemContentHash.make(contentHash),
                payload: { ...payload, labels: [...payload.labels] },
              }),
            ),
            [{ kind: "item", id: item.itemKey, repository: start.repository }],
          );
        const nextNow = yield* DateTime.now;
        yield* expectWrite(writer.markGone(item.itemKey, nextNow), [
          { kind: "item", id: item.itemKey, repository: start.repository },
        ]);
        const updatedNow = yield* DateTime.now;
        yield* expectUnchanged(writer.markGone(item.itemKey, updatedNow));
        const acknowledgements = yield* AttentionAcknowledgements;

        const acknowledgement = AttentionAcknowledgement.make({
          id: "need",
          revision: AttentionRevision.make("revision"),
          dismissedBy: Option.none(),
          dismissedAt: yield* DateTime.now,
        });
        yield* expectWrite(acknowledgements.dismiss(acknowledgement, [audience]), [
          { kind: "attention", id: "instance" },
        ]);
        yield* expectUnchanged(acknowledgements.dismiss(acknowledgement, [audience]));
        yield* expectWrite(acknowledgements.undo(AttentionKey.make(acknowledgement), [audience]), [
          { kind: "attention", id: "instance" },
        ]);
        yield* expectUnchanged(
          acknowledgements.undo(AttentionKey.make(acknowledgement), [audience]),
        );
      }).pipe(Effect.provide(services));
    }).pipe(
      Effect.provide([
        NodeServices.layer.pipe(Layer.provideMerge(changeBusLayer)),
        NodeCrypto.layer,
      ]),
      Effect.scoped,
    ),
);

it.effect("keeps a full run change when the same transaction also appends a transcript", () =>
  withRunStore(
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const database = yield* RunDatabase;
      const transaction = changeTransaction(database, bus);
      const full = {
        audience: { _tag: "Repository", repository: lifecycleSubmission.repository },
        target: { kind: "run", id: "run" },
      } as const;
      const narrow = { ...full, transcript: true } as const;
      for (const changes of [
        [full, narrow],
        [narrow, full],
      ]) {
        yield* transaction((_database, record) => Effect.forEach(changes, record));
        const journal = yield* Effect.scoped(bus.open);
        assert.deepStrictEqual(journal.history.at(-1)?.changes, [full]);
      }
    }),
  ).pipe(Effect.provide(changeBusLayer)),
);

const startTranscript = (id: string) =>
  Effect.gen(function* () {
    const store = yield* RunStore;
    const bus = yield* ChangeBus;
    const worker = WorkerName.make("local");
    const run = RunId.make(id);
    const submission = Submission.make({
      ...lifecycleSubmission,
      itemKey: ItemKey.make(id),
      event: Event.make({
        ...lifecycleSubmission.event,
        id: EventId.make(id),
        dedupKey: DedupKey.make(id),
      }),
    });
    yield* store.recordAndClaim(submission, run);
    const started = yield* store.beginAttempt(run, worker, "local", Option.none());
    assert(started._tag === "AttemptStarted");
    const attempt = started.execution.attempt;
    const session = ParentSession.make({
      id: AgentSessionId.make(id),
      agent: attempt.agent,
      brain: attempt.brain,
    });
    const audience = {
      _tag: "Repository",
      repository: submission.repository,
    } as const;
    const attemptChange = {
      audience,
      target: { kind: "attempt", id: attempt.id },
    } as const;
    const runChange = { audience, target: { kind: "run", id: run } } as const;
    const full: ReadonlyArray<ScopedChange> = [
      attemptChange,
      runChange,
      { audience, target: { kind: "item", id: submission.itemKey } },
    ];
    const narrow: ReadonlyArray<ScopedChange> = [
      { ...attemptChange, transcript: true },
      { ...runChange, transcript: true },
    ];
    const expectAppend = (
      sequence: number,
      payload: OutboundEnvelope["payload"],
      expected: ReadonlyArray<ScopedChange>,
    ) =>
      Effect.gen(function* () {
        const before = yield* Effect.scoped(bus.open);
        yield* store.appendTranscript(
          "outbound",
          OutboundEnvelope.make({
            version: PROTOCOL_VERSION,
            attemptId: attempt.id,
            sequence: Sequence.make(sequence),
            sentAt: yield* DateTime.now,
            payload,
          }),
        );
        const after = yield* Effect.scoped(bus.open);
        assert.strictEqual(after.revision, before.revision + 1);
        assert.deepStrictEqual(after.history.at(-1)?.changes, expected);
      });
    const expectUsage = (sequence: number, total: number, expected: ReadonlyArray<ScopedChange>) =>
      expectAppend(
        sequence,
        SessionEvent.make({
          event: SessionTokensUpdated.make({
            session,
            totalTokens: TokenCount.make(total),
          }),
        }),
        expected,
      );

    const attention: ReadonlyArray<ScopedChange> = [
      ...narrow,
      { audience, target: { kind: "attention", id: "instance" }, transcript: true },
    ];
    return { worker, session, expectAppend, expectUsage, narrow, full, attention };
  });

it.effect("refreshes attention when a worker stops responding and when it recovers", () =>
  withRunStore(
    Effect.gen(function* () {
      const { worker, expectAppend, attention } = yield* startTranscript("worker-notices");
      const lastAnsweredAt = yield* DateTime.now;
      yield* expectAppend(
        1,
        WorkerUnresponsive.make({
          worker,
          lastAnsweredAt,
          reason: "Probe timed out",
          unansweredProbes: WORKER_UNRESPONSIVE_PROBES,
        }),
        attention,
      );
      yield* expectAppend(2, WorkerResponsive.make({ worker, lastAnsweredAt }), attention);
    }),
  ).pipe(Effect.provide(changeBusLayer)),
);

it.effect("refreshes attention when a background wait starts and ends", () =>
  withRunStore(
    Effect.gen(function* () {
      const { session, expectAppend, attention } = yield* startTranscript("background-notices");
      yield* expectAppend(
        1,
        SessionEvent.make({
          event: AnswerWaiting.make({ session, since: yield* DateTime.now }),
        }),
        attention,
      );
      yield* expectAppend(
        2,
        SessionEvent.make({ event: AnswerWaitEnded.make({ session }) }),
        attention,
      );
    }),
  ).pipe(Effect.provide(changeBusLayer)),
);

it.effect(
  "limits usage notices independently for 30 seconds per attempt and always reports interventions",
  () =>
    withRunStore(
      Effect.gen(function* () {
        const a = yield* startTranscript("attempt-a");
        yield* a.expectUsage(1, 10, a.narrow);
        yield* TestClock.adjust("5 seconds");
        const b = yield* startTranscript("attempt-b");
        yield* TestClock.adjust("25 seconds");
        yield* a.expectUsage(2, 20, a.full);
        yield* b.expectUsage(1, 10, b.narrow);
        yield* TestClock.adjust("5 seconds");
        yield* a.expectUsage(3, 30, a.narrow);
        yield* b.expectUsage(2, 20, b.full);
        yield* TestClock.adjust("26 seconds");
        yield* a.expectUsage(4, 40, a.full);
        yield* TestClock.adjust("30 seconds");
        yield* a.expectUsage(5, 40, a.narrow);
        yield* a.expectUsage(6, 50, a.full);

        yield* TestClock.adjust("20 seconds");
        const applied = InterventionApplied.make({
          inputSequence: Sequence.make(1),
          intervention: Intervention.make({
            operator: "Alex",
            target: ParentTarget.make(),
            action: OperatorMessage.make({ message: "Check the logs" }),
          }),
          state: InterventionState.make({ held: true, paused: false }),
        });
        yield* a.expectAppend(7, applied, a.full);
        yield* TestClock.adjust("10 seconds");
        yield* a.expectUsage(8, 60, a.narrow);
      }),
    ).pipe(Effect.provide(changeBusLayer)),
);

it.effect("restores only the latest future pool reset deadlines after a store restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
    });
    const directory = InstanceDirectory.make(currentDirectory);
    const bus = yield* ChangeBus;
    const now = yield* DateTime.now;
    const withStore = <A, E, R>(operation: Effect.Effect<A, E, R | RunStore>) =>
      operation.pipe(
        Effect.provide(
          RunStore.layer.pipe(
            Layer.provide(localSqliteLayer(directory)),
            Layer.provide(undeclaredPools),
          ),
        ),
        Effect.scoped,
      );
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const run = RunId.make("restart-pool-run");
        yield* store.recordAndClaim(lifecycleSubmission, run);
        const started = yield* store.beginAttempt(
          run,
          WorkerName.make("local"),
          "local",
          Option.none(),
        );
        assert(started._tag === "AttemptStarted");
        const attempt = started.execution.attempt;
        for (const [index, pool, primaryMinutes, secondaryMinutes] of [
          [1, "chatgptPlan", 1, 1],
          [2, "chatgptPlan", 2, 3],
          [3, "claudePlan", -1, -1],
        ] as const) {
          const window = (minutes: number) =>
            Option.some(
              RateLimitWindow.make({
                usedPercent: 90,
                windowDurationMinutes: Option.some(60),
                resetsAt: Option.some(DateTime.add(now, { minutes })),
              }),
            );
          yield* store.appendTranscript(
            "outbound",
            OutboundEnvelope.make({
              version: PROTOCOL_VERSION,
              attemptId: attempt.id,
              sequence: Sequence.make(index),
              sentAt: now,
              payload: SessionEvent.make({
                event: PoolRateLimitsUpdated.make({
                  session: ParentSession.make({
                    id: AgentSessionId.make("restart-pool-session"),
                    agent: attempt.agent,
                    brain: attempt.brain,
                  }),
                  pool: BillingPool.make(pool),
                  login: Option.none(),
                  rateLimits: RateLimitsSnapshot.make({
                    limitId: Option.none(),
                    limitName: Option.none(),
                    primary: window(primaryMinutes),
                    secondary: window(secondaryMinutes),
                  }),
                }),
              }),
            }),
          );
        }
      }),
    );
    const beforeRestart = (yield* bus.open).revision;
    yield* withStore(
      Effect.gen(function* () {
        yield* RunStore;
        yield* TestClock.adjust("1 minute");

        assert.strictEqual((yield* bus.open).revision, beforeRestart);
        for (const count of [1, 2]) {
          yield* TestClock.adjust("1 minute");
          const snapshot = yield* bus.open;
          assert.strictEqual(snapshot.revision, beforeRestart + count);
          assert.deepStrictEqual(snapshot.history.at(-1)?.changes, [
            { audience: InstanceScope.make(), target: { kind: "attention", id: "instance" } },
          ]);
        }
        yield* TestClock.adjust("1 hour");

        assert.strictEqual((yield* bus.open).revision, beforeRestart + 2);
      }),
    );
  }).pipe(
    Effect.provide([NodeServices.layer.pipe(Layer.provideMerge(changeBusLayer)), NodeCrypto.layer]),
    Effect.scoped,
  ),
);
