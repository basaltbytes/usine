import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { Deferred, Duration, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { CredentialHolders, RunEngine, Submission } from "../src/engine/engine.ts";
import { LoopControl } from "../src/loop-control/loop-control.ts";
import { StepExecutor } from "../src/step-executor.ts";
import { engineLayer, submission, withInstance } from "./support.ts";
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

describe("the first Run with a Worker slot in a capacity group", () => {
  // Catches a Run that overtakes the first slot holder while that one still reads its settings, and
  // a Run that ignores that it must keep waiting and starts on another Worker's login.
  it.effect.each([
    { logins: "each Worker has its own login", gatewayHolds: false },
    { logins: "the Workers share a Gateway's login", gatewayHolds: true },
  ])("lets only the first Run with a slot test the provider when $logins", ({ gatewayHolds }) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<void>();
        const bothAsked = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const read = yield* Deferred.make<void>();
        let delayNextRead = false;
        // Both Runs wait for the group of `local`. At its next try, the Run of item-1 gets the first
        // slot, on `local`, and the Run of item-2 gets one on `remote` while the first Run reads.
        const provider = yield* scriptedProvider(
          minutes(1),
          { answers: false, holds: [answer] },
          Option.none(),
          ["local", "remote"],
          (item, count) => (item === "item-2" && count > 0 ? "remote" : "local"),
        );
        const executor = gatedSlots(provider.executor, (item, count, reserve) => {
          if (count !== 1) return reserve;
          return item === "item-1"
            ? Deferred.await(bothAsked).pipe(
                Effect.andThen(reserve),
                Effect.tap(() =>
                  Effect.sync(() => {
                    delayNextRead = true;
                  }),
                ),
              )
            : Deferred.succeed(bothAsked, undefined).pipe(
                Effect.andThen(Deferred.await(reading)),
                Effect.andThen(reserve),
              );
        });
        const holders = Layer.effect(
          CredentialHolders,
          Effect.map(CredentialHolders, ({ current }) => ({
            current: Effect.suspend(() => {
              if (!delayNextRead) return current;
              delayNextRead = false;
              return Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(read)),
                Effect.andThen(current),
              );
            }),
          })),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
          yield* settle(engine, [first]);
          const second = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
          const runs = [first, second];
          yield* settle(engine, runs);
          const progress = Effect.gen(function* () {
            const starts = yield* Ref.get(provider.starts);
            const leased = yield* Ref.get(provider.leased);
            return {
              started: starts.map(({ runId, worker, at }) => [runId, worker, at / minutes(1)]),
              leased,
            };
          });

          yield* TestClock.adjust(Duration.minutes(5));
          yield* Deferred.await(reading);
          yield* settle(engine, runs);
          // The second Run freed its slot, and the first one still reads.
          const beforeClaim = yield* progress;
          assert.deepStrictEqual(beforeClaim, { started: [[first, "local", 0]], leased: 1 });

          yield* Deferred.succeed(read, undefined);
          yield* awaitOpen(engine, runs, 1);
          yield* settle(engine, [second]);
          const tested = [
            [first, "local", 0],
            [first, "local", 5],
          ];
          const testing = yield* progress;
          assert.deepStrictEqual(testing, { started: tested, leased: 1 });

          yield* Deferred.succeed(answer, undefined);
          yield* settle(engine, runs, (state) => state === "Succeeded");
          const { started } = yield* progress;
          assert.deepStrictEqual(started, [...tested, [second, "remote", 5]]);
        }).pipe(
          Effect.provide(
            engineLayer(directory, executor).pipe(
              Layer.provide(gatewayHolds ? holders.pipe(Layer.provide(behindGateway)) : holders),
            ),
          ),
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
