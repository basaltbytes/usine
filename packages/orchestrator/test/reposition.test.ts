import { assert, describe, it } from "@effect/vitest";
import { LaneName } from "@usine/config/board";
import { PriorityValue } from "@usine/config/loop";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import type { ScopedChange } from "@usine/core/changes";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { Submission } from "@usine/engine/engine";
import { DateTime, Deferred, Effect, Logger, Option, Ref, Stream, TxPriorityQueue } from "effect";
import { leaseOrder } from "../src/lease-order.ts";
import { type PositionedReservation, repositioner } from "../src/scheduler/reposition.ts";

const github = PluginName.make("github");
const runId = RunId.make("run-1");
const loop = LoopName.make("start-dev");
const itemKey = ItemKey.make("basaltbytes/usine#1");

const submission = Submission.make({
  source: Option.some(PluginName.make("github")),
  event: Event.make({
    id: EventId.make("event-1"),
    dedupKey: DedupKey.make("dedup-1"),
    payload: {},
    receivedAt: DateTime.makeUnsafe("2026-12-10T08:00:00Z"),
  }),
  itemKey,
  loop,
  step: StepName.make("implement"),
  approval: "none",
  repository: RepositoryName.make("basaltbytes/usine"),
  revision: RepositoryRevision.make("HEAD"),
  task: AttemptTask.make("Implement issue 1."),
  agent: Agent.make({
    name: AgentName.make("developer"),
    brain: BrainSpec.make({
      harness: Harness.make("codex"),
      model: ModelId.make("gpt-5.6-sol"),
      effort: Effort.make("high"),
    }),
    persona: AgentPersona.make("Implement the issue."),
  }),
});

/** A queued Run whose position lacks the labels of the `github` plugin. */
const waiting: PositionedReservation = {
  runId,
  loop,
  itemKey,
  submission,
  awaits: Option.some(github),
  state: {},
  worker: Option.none(),
  targetWorkers: Option.none(),
  position: { priority: PriorityValue.make(0), lane: Option.none() },
  eventTime: 0,
  order: 0,
};

const logsIn = (lines: Array<ReadonlyArray<unknown>>) =>
  Logger.make<unknown, void>(({ message }) => {
    lines.push(Array.isArray(message) ? message : [message]);
  });

describe("repositioner", () => {
  it.effect("says that another reposition moved the Run when two read its position at once", () =>
    Effect.gen(function* () {
      const lines: Array<ReadonlyArray<unknown>> = [];
      const published: Array<ScopedChange> = [];
      const pending = yield* TxPriorityQueue.empty<PositionedReservation>(leaseOrder);
      yield* TxPriorityQueue.offer(pending, waiting).pipe(Effect.tx);
      const reads = yield* Ref.make(0);
      const gate = yield* Deferred.make<void>();
      const { offered } = repositioner({
        pending,
        positionOf: () =>
          Ref.update(reads, (count) => count + 1).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as({
              position: {
                priority: PriorityValue.make(0),
                lane: Option.some({ name: LaneName.make("Ready"), number: 1 }),
              },
              awaits: Option.none(),
            }),
          ),
        sources: {
          attached: Effect.succeed(new Set([github])),
          attachedChanges: Stream.never,
        },
        bus: {
          publish: (changes) => Effect.sync(() => published.push(...changes)),
          open: Effect.die("unused"),
        },
      });
      const scope = yield* Effect.scope;
      // Both repositions read the queued Run's position before either puts it back.
      yield* offered(waiting, scope).pipe(Effect.withLogger(logsIn(lines)));
      yield* offered(waiting, scope).pipe(Effect.withLogger(logsIn(lines)));
      const settle = Effect.gen(function* () {
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
      });
      yield* settle;
      const started = yield* Ref.get(reads);
      assert.strictEqual(started, 2);
      yield* Deferred.succeed(gate, undefined);
      yield* settle;

      assert.deepStrictEqual(
        lines.map(([message]) => message),
        [
          "The plugin of a queued Run's stream runs; the Run waits with the position it now reads",
          "Another reposition already read the queued Run's position again; the Run keeps that position",
        ],
      );
      const queued = yield* TxPriorityQueue.toArray(pending).pipe(Effect.tx);
      assert.deepStrictEqual(
        queued.map(({ runId: id, position }) => [
          id,
          Option.getOrNull(Option.map(position.lane, ({ name }): string => name)),
        ]),
        [[runId, "Ready"]],
      );
      assert.strictEqual(published.length, 1);
    }).pipe(Effect.scoped),
  );
});
