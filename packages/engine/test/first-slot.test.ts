import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { Deferred, Duration, Effect, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { CredentialHolders, RunEngine, Submission } from "../src/engine/engine.ts";
import { LoopControl } from "../src/loop-control/loop-control.ts";
import { StepExecutor } from "../src/step-executor.ts";
import { type Failures, flakyEngineLayer } from "./flaky-database.ts";
import { engineLayer, progressTimeout, submission, withInstance } from "./support.ts";
import {
  awaitOpen,
  behindGateway,
  claimed,
  minutes,
  scriptedProvider,
  settle,
} from "./scripted-provider.ts";

type Reserve = ReturnType<StepExecutor["Service"]["reserve"]>;

/**
 * Returns `executor` with `gate` around each reservation. `count` is the number of slots, from 0,
 * that the Run of `item` asked for before.
 */
const gatedSlots = (
  executor: Layer.Layer<StepExecutor>,
  gate: (item: string, count: number, reserve: Reserve) => Reserve,
) =>
  Layer.effect(
    StepExecutor,
    Effect.map(StepExecutor, (steps) => {
      const asked = new Map<string, number>();
      return StepExecutor.of({
        ...steps,
        reserve: (runId, request, worker) =>
          Effect.suspend(() => {
            const count = asked.get(request.itemKey) ?? 0;
            asked.set(request.itemKey, count + 1);
            return gate(request.itemKey, count, steps.reserve(runId, request, worker));
          }),
      });
    }),
  ).pipe(Layer.provide(executor));

interface Contest {
  /** The Worker of the slot that each Run gets at the next try. Every other slot is on `local`. */
  readonly workers: ReadonlyArray<string>;
  /** Whether the Workers share a Gateway's login, instead of a login per Worker. */
  readonly gatewayHolds: boolean;
  /** Runs before the first Run frees the slot that it got at the next try. */
  readonly cleanup?: Effect.Effect<void>;
}

/**
 * Runs `use` with a Run for each of `workers`, once the next try has come of the group on `local`
 * that they all wait for. The first Run got the first slot and still reads its settings, and then
 * each other Run got a slot in turn. The provider refused only the first Run's first Attempt, and
 * holds the Attempts at the next try until `answer`.
 */
const withFirstReading = <A, E, R>(
  { workers, gatewayHolds, cleanup = Effect.void }: Contest,
  use: (contest: {
    readonly engine: RunEngine["Service"];
    readonly runs: ReadonlyArray<RunId>;
    /** Lets the Run at `index` finish the read between its slot and the claim of its group. */
    readonly finishRead: (index: number) => Effect.Effect<void>;
    readonly answer: Effect.Effect<void>;
    /** The Run, Worker, and minute of each Attempt that started, and the number of slots held. */
    readonly progress: Effect.Effect<{
      readonly started: ReadonlyArray<ReadonlyArray<string | number>>;
      readonly leased: number;
    }>;
  }) => Effect.Effect<A, E, R>,
) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const gates = Effect.forEach(workers, () => Deferred.make<void>());
      const [asked, leased, reads] = yield* Effect.all([gates, gates, gates]);
      const reading = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const open = (gate: Deferred.Deferred<void> | undefined) =>
        gate === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(gate, undefined));
      const pass = (gate: Deferred.Deferred<void> | undefined) =>
        gate === undefined ? Effect.void : Deferred.await(gate);
      const indexOf = (item: string) => Number(item.replace("item-", "")) - 1;
      // The Runs that hold a slot from the next try and haven't read the credential holders since.
      const unread = new Set<number>();
      const provider = yield* scriptedProvider(
        minutes(1),
        { answers: false, holds: [answer] },
        Option.none(),
        ["local", "remote", "other"],
        (item, count) => (count === 1 ? workers[indexOf(item)] : undefined) ?? "local",
      );
      const executor = gatedSlots(provider.executor, (item, count, reserve) => {
        if (count !== 1) return reserve;
        const index = indexOf(item);
        const turn =
          index === 0
            ? Effect.forEach(asked, pass, { discard: true })
            : Effect.andThen(pass(reading), pass(index === 1 ? undefined : leased[index - 1]));
        return open(asked[index]).pipe(
          Effect.andThen(turn),
          Effect.andThen(reserve),
          Effect.tap(() => Effect.sync(() => unread.add(index))),
          Effect.tap(() => open(leased[index])),
          Effect.map((lease) => ({
            ...lease,
            release: Effect.sync(() => unread.delete(index)).pipe(
              Effect.andThen(index === 0 ? cleanup : Effect.void),
              Effect.andThen(lease.release),
            ),
          })),
        );
      });
      const holders = Layer.effect(
        CredentialHolders,
        Effect.map(CredentialHolders, ({ current }) => ({
          current: Effect.suspend(() => {
            const [index] = unread;
            if (index === undefined) return current;
            unread.delete(index);
            return open(index === 0 ? reading : undefined).pipe(
              Effect.andThen(pass(reads[index])),
              Effect.andThen(current),
            );
          }),
        })),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runs: Array<RunId> = [];
        for (const number of workers.keys()) {
          const item = `item-${number + 1}`;
          const runId = yield* claimed(engine, submission({ number: number + 1, item }));
          runs.push(runId);
          yield* settle(engine, runs);
        }
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Effect.forEach(leased, pass, { discard: true });
        yield* settle(engine, runs);
        yield* use({
          engine,
          runs,
          finishRead: (index) => open(reads[index]),
          answer: open(answer),
          progress: Effect.gen(function* () {
            const starts = yield* Ref.get(provider.starts);
            return {
              started: starts.map(({ runId, worker, at }) => [runId, worker, at / minutes(1)]),
              leased: yield* Ref.get(provider.leased),
            };
          }),
        });
      }).pipe(
        Effect.provide(
          engineLayer(directory, executor).pipe(
            Layer.provide(gatewayHolds ? holders.pipe(Layer.provide(behindGateway)) : holders),
          ),
        ),
      );
    }),
  );

const logins = [
  { logins: "each Worker has its own login", gatewayHolds: false },
  { logins: "the Workers share a Gateway's login", gatewayHolds: true },
];

describe("the first Run with a Worker slot in a capacity group", () => {
  // Catches a Run that overtakes the first slot holder while that one still reads its settings.
  it.effect.each(logins)(
    "lets only the first Run with a slot test the provider when $logins",
    ({ gatewayHolds }) =>
      withFirstReading(
        { workers: ["local", "remote"], gatewayHolds },
        ({ engine, runs, finishRead, answer, progress }) =>
          Effect.gen(function* () {
            const [first, second] = runs;
            assert(first !== undefined && second !== undefined);
            // The second Run freed its slot, and the first one still reads.
            const beforeClaim = yield* progress;
            assert.deepStrictEqual(beforeClaim, { started: [[first, "local", 0]], leased: 1 });

            yield* finishRead(0);
            yield* awaitOpen(engine, runs, 1);
            yield* settle(engine, [second]);
            const tested = [
              [first, "local", 0],
              [first, "local", 5],
            ];
            const testing = yield* progress;
            assert.deepStrictEqual(testing, { started: tested, leased: 1 });

            yield* answer;
            yield* settle(engine, runs, (state) => state === "Succeeded");
            const { started } = yield* progress;
            assert.deepStrictEqual(started, [...tested, [second, "local", 5]]);
          }),
      ),
  );

  // Catches later slot holders that all start, or start out of turn, once the first one is gone, and
  // a group that no Run tests until the canceled Run's slot is free.
  it.effect.each(logins)(
    "lets one other Run test the provider when the first is canceled while it reads and $logins",
    ({ gatewayHolds }) =>
      Effect.gen(function* () {
        const cleaned = yield* Deferred.make<void>();
        yield* withFirstReading(
          {
            workers: ["local", "remote", "other"],
            gatewayHolds,
            cleanup: Deferred.await(cleaned),
          },
          ({ engine, runs, finishRead, answer, progress }) =>
            Effect.gen(function* () {
              const [first, second, third] = runs;
              assert(first !== undefined && second !== undefined && third !== undefined);
              const canceling = yield* Effect.forkChild(engine.cancel(first));
              yield* settle(engine, [first]);
              // The last Run would claim its group first if it still held its slot.
              yield* finishRead(2);
              yield* settle(engine, [first]);
              yield* finishRead(1);
              yield* awaitOpen(engine, runs, 1);
              yield* settle(engine, [first]);
              const tested = [
                [first, "local", 0],
                [second, "local", 5],
              ];
              // The canceled Run still holds its slot.
              const testing = yield* progress;
              assert.deepStrictEqual(testing, { started: tested, leased: 2 });

              yield* Deferred.succeed(cleaned, undefined);
              yield* Fiber.join(canceling);
              yield* answer;
              yield* settle(engine, [second, third], (state) => state === "Succeeded");
              const { started } = yield* progress;
              assert.deepStrictEqual(started, [...tested, [third, "local", 5]]);
            }),
        );
      }),
  );

  // Catches a group that no Run tests while its first slot holder runs on another Worker's login.
  it.effect("lets another Run test the group when the first starts on another login", () =>
    withFirstReading(
      { workers: ["remote", "local"], gatewayHolds: false },
      ({ engine, runs, finishRead, answer, progress }) =>
        Effect.gen(function* () {
          const [first, second] = runs;
          assert(first !== undefined && second !== undefined);
          yield* finishRead(0);
          yield* awaitOpen(engine, runs, 2);
          const testing = yield* progress;
          assert.deepStrictEqual(testing, {
            started: [
              [first, "local", 0],
              [first, "remote", 5],
              [second, "local", 5],
            ],
            leased: 2,
          });

          yield* answer;
          yield* settle(engine, runs, (state) => state === "Succeeded");
        }),
    ),
  );

  // Catches a first slot holder that starts beside the Attempt of an operator retry.
  it.effect.each([{ worker: "local" }, { worker: "remote" }])(
    "keeps the first Run with a slot, on $worker, waiting while an operator retry tests the group",
    ({ worker }) =>
      withFirstReading(
        { workers: [worker, "local"], gatewayHolds: false },
        ({ engine, runs, finishRead, answer, progress }) =>
          Effect.gen(function* () {
            const [first, second] = runs;
            assert(first !== undefined && second !== undefined);
            yield* engine.retry(second);
            yield* awaitOpen(engine, runs, 1);
            yield* finishRead(0);
            yield* settle(engine, [first]);
            const tested = [
              [first, "local", 0],
              [second, "local", 5],
            ];
            const testing = yield* progress;
            assert.deepStrictEqual(testing, { started: tested, leased: 1 });

            yield* answer;
            yield* settle(engine, runs, (state) => state === "Succeeded");
            const { started } = yield* progress;
            assert.deepStrictEqual(started, [...tested, [first, "local", 5]]);
          }),
      ),
  );

  // Catches a retry that gives back the slot that its Run queued for, and waits for another one.
  it.effect("starts an operator retry in the slot that its Run already waits for", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const queued = yield* Deferred.make<void>();
        const free = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const provider = yield* scriptedProvider(minutes(1), { answers: false, holds: [answer] });
        const executor = gatedSlots(provider.executor, (item, count, reserve) => {
          if (item === "item-1" || count === 0) return reserve;
          // No other slot gets free for the second Run.
          if (count > 1) return Effect.never;
          return Deferred.succeed(queued, undefined).pipe(
            Effect.andThen(Deferred.await(free)),
            Effect.andThen(reserve),
          );
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
          yield* settle(engine, [first]);
          const second = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
          yield* settle(engine, [first, second]);

          yield* TestClock.adjust(Duration.minutes(5));
          yield* Deferred.await(queued);
          const testing = yield* awaitOpen(engine, [first, second], 1);
          assert.deepStrictEqual(testing, [first]);

          yield* engine.retry(second);
          yield* Deferred.succeed(free, undefined);
          const open = yield* awaitOpen(engine, [first, second], 2);
          assert.deepStrictEqual(open, [first, second]);

          yield* Deferred.succeed(answer, undefined);
          yield* settle(engine, [first, second], (state) => state === "Succeeded");
        }).pipe(Effect.provide(engineLayer(directory, executor)));
      }),
    ),
  );

  // Catches a group that no Run tests until the slot of a Run that failed on the store is free.
  it.effect("lets another Run test the group when the store fails for the first with a slot", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const failures: Failures = { left: 0 };
        const queued = yield* Deferred.make<void>();
        const freeing = yield* Deferred.make<void>();
        const freed = yield* Deferred.make<void>();
        const provider = yield* scriptedProvider(minutes(1));
        // The store fails from the first Run's slot until that Run gives the slot back. The second
        // Run is in the worker queue before that, so it reads nothing meanwhile.
        const executor = gatedSlots(provider.executor, (item, count, reserve) => {
          if (count !== 1) return reserve;
          if (item === "item-2")
            return Deferred.succeed(queued, undefined).pipe(
              Effect.andThen(Deferred.await(freeing)),
              Effect.andThen(reserve),
            );
          return Deferred.await(queued).pipe(
            Effect.andThen(reserve),
            Effect.map((lease) => {
              failures.left = Number.POSITIVE_INFINITY;
              return {
                ...lease,
                release: Effect.sync(() => {
                  failures.left = 0;
                }).pipe(
                  Effect.andThen(Deferred.succeed(freeing, undefined)),
                  Effect.andThen(Deferred.await(freed)),
                  Effect.andThen(lease.release),
                ),
              };
            }),
          );
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
          yield* settle(engine, [first]);
          const second = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
          yield* settle(engine, [first, second]);

          yield* TestClock.adjust(Duration.minutes(5));
          // The first Run's fiber fails once its store retries are used up. Its reads take real time,
          // so no number of clock steps is enough, and the store fails for this test until then.
          yield* Effect.raceFirst(
            Deferred.await(freeing).pipe(
              Effect.timeoutOrElse({
                duration: progressTimeout,
                orElse: () =>
                  Effect.die(`The first Run did not give its slot back in ${progressTimeout}`),
              }),
              TestClock.withLive,
            ),
            Effect.forever(TestClock.adjust("100 millis")),
          );
          yield* settle(engine, [second], (state) => state === "Succeeded");
          const starts = yield* Ref.get(provider.starts);
          assert.deepStrictEqual(
            starts.map(({ runId }) => runId),
            [first, second],
          );
        }).pipe(
          Effect.ensuring(Deferred.succeed(freed, undefined)),
          Effect.provide(flakyEngineLayer(directory, failures, executor)),
        );
      }),
    ),
  );

  // Catches a Run that keeps its group to itself after it gave back the first slot.
  it.effect(
    "lets another Run test the group when the Loop of the first Run with a slot pauses",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          const paused = yield* Deferred.make<void>();
          const freed = yield* Deferred.make<void>();
          const provider = yield* scriptedProvider(minutes(1));
          const executor = gatedSlots(provider.executor, (item, count, reserve) => {
            if (count !== 1) return reserve;
            return item === "item-1"
              ? Deferred.succeed(asked, undefined).pipe(
                  Effect.andThen(Deferred.await(paused)),
                  Effect.andThen(reserve),
                  Effect.map((lease) => ({
                    ...lease,
                    release: Effect.andThen(lease.release, Deferred.succeed(freed, undefined)),
                  })),
                )
              : Effect.andThen(Deferred.await(freed), reserve);
          });
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const controls = yield* LoopControl;
            const held = yield* claimed(
              engine,
              Submission.make({
                ...submission({ number: 1, item: "item-1" }),
                loop: LoopName.make("paused"),
              }),
            );
            yield* settle(engine, [held]);
            const other = yield* claimed(
              engine,
              Submission.make({
                ...submission({ number: 2, item: "item-2" }),
                loop: LoopName.make("other"),
              }),
            );
            yield* settle(engine, [held, other]);

            yield* TestClock.adjust(Duration.minutes(5));
            yield* Deferred.await(asked);
            yield* controls.pause(LoopName.make("paused"));
            yield* Deferred.succeed(paused, undefined);
            yield* settle(engine, [other], (state) => state === "Succeeded");
            const starts = yield* Ref.get(provider.starts);
            assert.deepStrictEqual(
              starts.map(({ runId, at }) => [runId, at]),
              [
                [held, 0],
                [other, minutes(5)],
              ],
            );
          }).pipe(Effect.provide(engineLayer(directory, executor)));
        }),
      ),
  );
});
