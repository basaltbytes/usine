// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { QuestionFailure } from "@usine/core/attempt/failure";
import { CiHandedOff } from "@usine/core/ci";
import { Event } from "@usine/core/event";
import { LoopName, type ItemMode } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Deferred, Effect, Option } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { claimRun, type OpenRun } from "../src/engine/lifecycle.ts";
import { Submission, runIdFor } from "../src/engine/submission.ts";
import { RunReader } from "../src/run-reader/run-reader.ts";
import { RunStore } from "../src/store/store.ts";
import { savedSettings, TriggerRecheck } from "../src/trigger-condition.ts";
import { head, policy, pushed, required } from "./ci-fixtures.ts";
import { withRunStore } from "./store/support.ts";
import {
  committedBeforeCrash,
  polling,
  conditionLayer,
  engineLayer,
  slottedExecutor,
  stillMatches,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const event = (number: number, loop: string, itemMode: ItemMode = "exclusive") =>
  Submission.make({
    ...submission({ number, approval: "required" }),
    loop: LoopName.make(loop),
    itemMode,
  });

describe("claimRun", () => {
  const other = (itemMode: ItemMode): OpenRun => ({
    loop: LoopName.make("other"),
    runId: RunId.make("other"),
    state: RunState.Pending.make(),
    itemMode: Option.some(itemMode),
  });
  const reader = other("shared");
  const writer = other("exclusive");
  it.each([
    ["exclusive", [], false, "OpenRun"],
    ["exclusive", [reader], false, "QueueEvent"],
    ["exclusive", [writer], false, "QueueEvent"],
    ["shared", [], false, "OpenRun"],
    ["shared", [reader], false, "OpenRun"],
    ["shared", [reader, writer], false, "QueueEvent"],
    ["shared", [reader], true, "QueueEvent"],
  ] as const)("%s with %j and earlier writer %s decides %s", (mode, open, earlier, expected) => {
    const candidate = event(1, "candidate", mode);
    assert.strictEqual(
      claimRun(
        {
          loop: candidate.loop,
          eventId: candidate.event.id,
          itemMode: Option.some(candidate.itemMode),
          ciFailureHead: Option.none(),
        },
        open,
        earlier,
      )._tag,
      expected,
    );
  });
});

it.effect("only the same loop supersedes its pending run", () =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      const first = RunId.make("first");
      yield* store.recordAndClaim(event(1, "a"), first);
      const queued = yield* store.recordAndClaim(event(2, "b"), RunId.make("second"));
      assert.strictEqual(queued.result._tag, "Queued");
      const pending = yield* store.snapshot(first);
      assert.strictEqual(pending.run.state._tag, "Pending");
      const replacement = yield* store.recordAndClaim(event(3, "a"), RunId.make("replacement"));
      assert.deepStrictEqual(replacement.supersededRun, Option.some(first));
      const canceled = yield* store.snapshot(first);
      assert(canceled.run.state._tag === "Canceled");
      assert.strictEqual(canceled.run.state.reason._tag, "Superseded");
    }),
  ),
);

it.effect("a writer received at the same time as a reader has no earlier place", () =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      yield* store.recordAndClaim(event(1, "first", "shared"), RunId.make("first"));
      const writer = event(2, "a-writer");
      const queued = yield* store.recordAndClaim(writer, RunId.make("writer"));
      assert.strictEqual(queued.result._tag, "Queued");
      const reader = event(3, "b-reader", "shared");
      const admitted = yield* store.recordAndClaim(
        Submission.make({
          ...reader,
          event: Event.make({ ...reader.event, receivedAt: writer.event.receivedAt }),
        }),
        RunId.make("reader"),
      );
      assert.strictEqual(admitted.result._tag, "Claimed");
    }),
  ),
);

it.live.each(["shared", "exclusive"] as const)(
  "a running %s loop holds the writer and later readers",
  (mode) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const worker = yield* slottedExecutor([Effect.never]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(
            Submission.make({ ...event(1, "a", mode), approval: "none" }),
          );
          assert(first._tag === "Claimed");
          yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Running");
          if (mode === "shared") {
            const second = yield* engine.submit(event(2, "b", "shared"));
            assert(second._tag === "Claimed");
            yield* engine.cancel(second.runId);
          }
          const writer = event(3, "writer");
          const reader = event(4, "reader", "shared");
          assert.strictEqual((yield* engine.submit(writer))._tag, "Queued");
          const sightings = yield* (yield* RunReader).sightings([writer.itemKey]);
          assert.deepStrictEqual(
            sightings.find((row) => row.loop === writer.loop)?.behind,
            Option.some({ runId: first.runId, loop: LoopName.make("a") }),
          );
          assert.strictEqual((yield* engine.submit(reader))._tag, "Queued");
          yield* engine.reconcile;
          yield* engine.cancel(first.runId);
          const writerId = yield* runIdFor(writer);
          const readerId = yield* runIdFor(reader);
          yield* waitFor(engine, writerId, ({ run }) => run.state._tag === "Waiting");
          assert.strictEqual(
            (yield* Effect.flip(engine.inspect(readerId)))._tag,
            "RunNotFoundError",
          );
          yield* engine.cancel(writerId);
          yield* waitFor(engine, readerId, ({ run }) => run.state._tag === "Waiting");
        }).pipe(Effect.provide(engineLayer(directory, worker.executor)));
      }),
    ),
);

it.live.each([
  { restart: false, writerFirst: false },
  { restart: false, writerFirst: true },
  { restart: true, writerFirst: false },
  { restart: true, writerFirst: true },
])(
  "admits queues by oldest event with newest task (restart $restart, writer first $writerFirst)",
  ({ restart, writerFirst }) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const first = event(1, "a");
        const writer = event(writerFirst ? 2 : 5, "d");
        const b = event(3, "b", "shared");
        const c = event(4, "c", "shared");
        const newer = event(6, "b", "shared");
        const waiting = writerFirst ? [writer, b, c, newer] : [b, c, writer, newer];
        const firstId = yield* runIdFor(first);
        const writerId = yield* runIdFor(writer);
        const bId = yield* runIdFor(newer);
        const cId = yield* runIdFor(c);
        if (restart)
          yield* committedBeforeCrash(directory, (store) =>
            Effect.gen(function* () {
              yield* store.recordAndClaim(first, firstId);
              for (const value of waiting) {
                const claim = yield* store.recordAndClaim(value, RunId.make(value.event.id));
                assert.strictEqual(claim.result._tag, "Queued");
              }
              yield* store.cancel(firstId);
            }),
          );
        const worker = yield* slottedExecutor([]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          if (restart) yield* engine.reconcile;
          else {
            yield* engine.submit(first);
            yield* waitFor(engine, firstId, ({ run }) => run.state._tag === "Waiting");
            for (const value of waiting)
              assert.strictEqual((yield* engine.submit(value))._tag, "Queued");
            yield* engine.cancel(firstId);
          }
          if (writerFirst) {
            yield* waitFor(engine, writerId, ({ run }) => run.state._tag === "Waiting");
            for (const id of [bId, cId])
              assert.strictEqual((yield* Effect.flip(engine.inspect(id)))._tag, "RunNotFoundError");
            yield* engine.cancel(writerId);
          }
          const opened = yield* waitFor(engine, bId, ({ run }) => run.state._tag === "Waiting");
          assert.strictEqual(opened.task, newer.task);
          yield* waitFor(engine, cId, ({ run }) => run.state._tag === "Waiting");
          yield* engine.cancel(bId);
          if (!writerFirst)
            assert.strictEqual(
              (yield* Effect.flip(engine.inspect(writerId)))._tag,
              "RunNotFoundError",
            );
          yield* engine.cancel(cId);
          if (!writerFirst)
            yield* waitFor(engine, writerId, ({ run }) => run.state._tag === "Waiting");
        }).pipe(Effect.provide(engineLayer(directory, worker.executor)));
      }),
    ),
);

it.live(
  "revokes a stale writer and admits the next loop with its refreshed mode in the same pass",
  () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const worker = yield* slottedExecutor([]);
        const condition = conditionLayer((candidate) =>
          candidate.loop === "stale"
            ? Effect.succeed(TriggerRecheck.NoLongerMatches())
            : candidate.loop === "changed"
              ? Effect.succeed(
                  TriggerRecheck.Matches({
                    settings: { ...savedSettings(candidate), itemMode: "exclusive" },
                  }),
                )
              : stillMatches(candidate),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(event(1, "a"));
          assert(first._tag === "Claimed");
          const changed = event(3, "changed", "shared");
          const last = event(4, "last", "shared");
          for (const candidate of [event(2, "stale"), changed, last])
            assert.strictEqual((yield* engine.submit(candidate))._tag, "Queued");
          yield* engine.cancel(first.runId);
          const id = yield* runIdFor(changed);
          const lastId = yield* runIdFor(last);
          const current = yield* engine.inspect(id);
          assert.deepStrictEqual(current.itemMode, Option.some("exclusive"));
          assert.strictEqual((yield* Effect.flip(engine.inspect(lastId)))._tag, "RunNotFoundError");
          yield* engine.cancel(id);
          yield* waitFor(engine, lastId, ({ run }) => run.state._tag === "Waiting");
        }).pipe(Effect.provide(engineLayer(directory, worker.executor, condition)));
      }),
    ),
);

it.live("a suppressed writer leaves the next loop free to open", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const worker = yield* slottedExecutor([
        Deferred.await(gate).pipe(Effect.andThen(QuestionFailure.make({ question: "Proceed?" }))),
      ]);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const first = yield* engine.submit(submission({ number: 1 }));
        assert(first._tag === "Claimed");
        yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Running");
        const next = event(3, "next", "shared");
        assert.strictEqual((yield* engine.submit(submission({ number: 2 })))._tag, "Queued");
        assert.strictEqual((yield* engine.submit(next))._tag, "Queued");
        yield* Deferred.succeed(gate, undefined);
        const id = yield* runIdFor(next);
        yield* engine.inspect(id).pipe(
          Effect.retry({
            while: (error) => error._tag === "RunNotFoundError",
            schedule: polling,
          }),
        );
        yield* waitFor(engine, id, ({ run }) => run.state._tag === "Waiting");
      }).pipe(Effect.provide(engineLayer(directory, worker.executor)));
    }),
  ),
);

it.live("admits the requested fix loop on the waiting head and hands off its source", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const worker = yield* slottedExecutor([Effect.succeed(pushed)]);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const source = yield* engine.submit(required());
        assert(source._tag === "Claimed");
        yield* waitFor(engine, source.runId, ({ run }) => run.state._tag === "AwaitingCi");
        const stale = yield* engine.submit(
          Submission.make({
            ...event(2, policy.fixLoop),
            ciFailureHead: Option.some(CommitSha.make("b".repeat(40))),
          }),
        );
        assert.strictEqual(stale._tag, "Queued");
        const fix = yield* engine.submit(
          Submission.make({ ...event(3, policy.fixLoop), ciFailureHead: Option.some(head) }),
        );
        assert(fix._tag === "Claimed");
        yield* engine.settleCi(
          source.runId,
          head,
          CiHandedOff.make({ reason: "CI failed", fixRunId: fix.runId }),
        );
        const done = yield* engine.inspect(source.runId);
        assert(done.run.state._tag === "HandedOff");
        assert.strictEqual(done.run.state.fixRunId, fix.runId);
      }).pipe(Effect.provide(engineLayer(directory, worker.executor)));
    }),
  ),
);
