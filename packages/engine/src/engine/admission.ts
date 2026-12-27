import { ChangeBus } from "@usine/core/changes";
import type { Run, RunId } from "@usine/core/run";
import type { ReleaseVersion } from "@usine/core/upgrade";
import type * as AttemptChannel from "@usine/core/attempt/channel";
import {
  Context,
  DateTime,
  Deferred,
  type Duration,
  Effect,
  FiberMap,
  Layer,
  Option,
  Ref,
  type Scope,
  TxRef,
} from "effect";
import { type AttemptPhase, isShort, phaseAfter } from "./phase.ts";
import { RunEngineShutdown } from "./shutdown.ts";
import { UpgradeDrain, UpgradeWait } from "./upgrade.ts";

interface UpgradePause {
  readonly wait: UpgradeWait;
  readonly empty: Deferred.Deferred<void>;
}

/** Coordinates worker reservations, attempt admission, and outcome persistence. */
export class AttemptAdmission extends Context.Service<
  AttemptAdmission,
  {
    readonly withAttempt: <A, E, R, B, E2, R2>(
      runId: RunId,
      reserve: Effect.Effect<A, E, R | Scope.Scope>,
      attempt: (resource: A) => Effect.Effect<B, E2, R2>,
    ) => Effect.Effect<B, E | E2, Exclude<R, Scope.Scope> | R2>;
    /** Records what the admitted Attempt of `runId` does now. Does nothing for another Run. */
    readonly enterPhase: (runId: RunId, phase: AttemptPhase) => Effect.Effect<void>;
    /** Enters the phase that begins with `envelope`, once the transcript of `runId` has it. */
    readonly recorded: (runId: RunId, envelope: AttemptChannel.Envelope) => Effect.Effect<void>;
    /** Enters `phase`, which the reattached Attempt of the Run goes on in, and tells the Run's readers. */
    readonly reattached: (
      run: Pick<Run, "id" | "loop">,
      phase: AttemptPhase,
    ) => Effect.Effect<void>;
    /** What each admitted Attempt does now, by its Run. */
    readonly phases: Effect.Effect<ReadonlyMap<RunId, AttemptPhase>>;
    readonly drain: Effect.Effect<void>;
    /**
     * Closes admission until restart, runs `meanwhile`, and then waits until no admitted Attempt is
     * in a short phase, for at most `limit` in total. Doesn't wait for running agents.
     */
    readonly handover: (
      limit: Duration.Input,
      meanwhile: Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /** Defers new Attempts for the upgrade to `target`, without waiting for admitted ones. */
    readonly deferForUpgrade: (target: ReleaseVersion) => Effect.Effect<void>;
    readonly waitForUpgrade: (target: ReleaseVersion) => Effect.Effect<void>;
    readonly cancelUpgrade: Effect.Effect<void>;
    readonly upgradeDrain: Effect.Effect<Option.Option<UpgradeDrain>>;
  }
>()("@usine/engine/engine/admission/AttemptAdmission") {
  static readonly layer = Layer.effect(
    AttemptAdmission,
    Effect.gen(function* () {
      const hostShutdown = yield* Effect.serviceOption(RunEngineShutdown);
      const shutdown = Option.isSome(hostShutdown)
        ? hostShutdown.value
        : yield* Deferred.make<void>();
      const bus = yield* ChangeBus;
      const timers = yield* FiberMap.make<"upgrade">();
      const changed = bus.publish([
        { audience: { _tag: "Readers" }, target: { kind: "configuration", id: "instance" } },
      ]);
      const active = yield* TxRef.make<ReadonlyMap<RunId, AttemptPhase>>(new Map());
      const waiting = yield* Ref.make<ReadonlySet<RunId>>(new Set());
      const empty = yield* Deferred.make<void>();
      const gate = yield* Ref.make({
        upgrade: Option.none<UpgradePause>(),
        changed: yield* Deferred.make<void>(),
      });

      const enter = Effect.fn("AttemptAdmission.enter")(function* (runId: RunId) {
        yield* Effect.annotateCurrentSpan({ runId });
        return yield* TxRef.modify(active, (current) =>
          Deferred.isDoneUnsafe(shutdown) || Option.isSome(Ref.getUnsafe(gate).upgrade)
            ? ([false, current] as const)
            : ([true, new Map(current).set(runId, "preparing")] as const),
        );
      });

      const leave = Effect.fn("AttemptAdmission.leave")(function* (runId: RunId) {
        yield* Effect.annotateCurrentSpan({ runId });
        const remaining = yield* TxRef.modify(active, (current) => {
          const next = new Map([...current].filter(([id]) => id !== runId));
          return [next, next];
        });
        const { upgrade } = yield* Ref.get(gate);
        if ((yield* Deferred.isDone(shutdown)) || Option.isSome(upgrade)) {
          yield* Effect.logInfo("Attempt settled during drain", {
            runId,
            remainingRunIds: [...remaining.keys()],
          });
          if (remaining.size === 0) {
            if (yield* Deferred.isDone(shutdown)) yield* Deferred.succeed(empty, undefined);
            if (Option.isSome(upgrade)) yield* Deferred.succeed(upgrade.value.empty, undefined);
          }
        }
      });

      const withAttempt = Effect.fn("AttemptAdmission.withAttempt")(function* <A, E, R, B, E2, R2>(
        runId: RunId,
        reserve: Effect.Effect<A, E, R | Scope.Scope>,
        attempt: (resource: A) => Effect.Effect<B, E2, R2>,
      ) {
        yield* Effect.annotateCurrentSpan({ runId });
        const removeWaiting = Ref.modify(
          waiting,
          (runs) => [runs.has(runId), new Set([...runs].filter((id) => id !== runId))] as const,
        ).pipe(
          Effect.flatMap((removed) =>
            removed && Option.isSome(Ref.getUnsafe(gate).upgrade) ? changed : Effect.void,
          ),
        );
        return yield* Effect.acquireUseRelease(
          Ref.update(waiting, (runs) => new Set([...runs, runId])).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                Option.isSome(Ref.getUnsafe(gate).upgrade) ? changed : Effect.void,
              ),
            ),
          ),
          () =>
            Effect.gen(function* () {
              while (true) {
                const current = yield* Ref.get(gate);
                if (yield* Deferred.isDone(shutdown)) return yield* Effect.never;
                if (Option.isSome(current.upgrade)) {
                  yield* Deferred.await(current.changed);
                  continue;
                }
                const result = yield* Effect.scoped(
                  Effect.gen(function* () {
                    // Reservations and admission both register cleanup in this scope, including a
                    // reservation that completes just as the drain wins the race.
                    const prepared = yield* Effect.raceFirst(
                      reserve.pipe(
                        Effect.flatMap((resource) =>
                          Effect.acquireRelease(enter(runId), (admitted) =>
                            (admitted ? leave(runId) : Effect.void).pipe(Effect.orDie),
                          ).pipe(
                            Effect.map((admitted) =>
                              admitted ? Option.some(resource) : Option.none<A>(),
                            ),
                          ),
                        ),
                      ),
                      Effect.raceFirst(
                        Deferred.await(shutdown),
                        Deferred.await(current.changed),
                      ).pipe(Effect.as(Option.none<A>())),
                    );
                    if (Option.isNone(prepared)) return Option.none<B>();
                    yield* removeWaiting;
                    const attemptResult = yield* attempt(prepared.value);
                    return Option.some(attemptResult);
                  }),
                );
                if (Option.isSome(result)) return result.value;
              }
            }),
          () => removeWaiting,
        );
      });

      const waitForUpgrade = Effect.fn("AttemptAdmission.waitForUpgrade")(function* (
        target: ReleaseVersion,
      ) {
        const wait = UpgradeWait.make({ target, since: yield* DateTime.now });
        const pause = { wait, empty: yield* Deferred.make<void>() };
        const next = { upgrade: Option.some(pause), changed: yield* Deferred.make<void>() };
        const previous = yield* Ref.modify(gate, (current) => [
          current,
          Option.isSome(current.upgrade) ? current : next,
        ]);
        if (Option.isSome(previous.upgrade)) {
          yield* Effect.logDebug("Joining the pending upgrade drain", {
            target: previous.upgrade.value.wait.target,
          });
          return previous.upgrade.value.empty;
        }
        yield* Deferred.succeed(previous.changed, undefined);
        yield* changed;
        yield* FiberMap.run(
          timers,
          "upgrade",
          Effect.sleep("10 minutes").pipe(Effect.andThen(changed)),
        );
        yield* Effect.annotateCurrentSpan({ target });
        yield* Effect.logWarning("The upgrade defers new attempts until restart or cancellation", {
          target,
          deferredRuns: (yield* Ref.get(waiting)).size,
          activeRunIds: [...(yield* TxRef.get(active)).keys()],
        });
        if ((yield* TxRef.get(active)).size === 0) yield* Deferred.succeed(pause.empty, undefined);
        return pause.empty;
      }, Effect.uninterruptible);

      const cancelUpgrade = Effect.fn("AttemptAdmission.cancelUpgrade")(function* () {
        const previous = yield* Ref.getAndSet(gate, {
          upgrade: Option.none(),
          changed: yield* Deferred.make<void>(),
        });
        yield* Deferred.succeed(previous.changed, undefined);
        if (Option.isSome(previous.upgrade)) {
          yield* FiberMap.remove(timers, "upgrade");
          yield* changed;
          yield* Effect.annotateCurrentSpan({ target: previous.upgrade.value.wait.target });
          yield* Effect.logInfo("Upgrade wait canceled", {
            target: previous.upgrade.value.wait.target,
            shuttingDown: yield* Deferred.isDone(shutdown),
            deferredRuns: (yield* Ref.get(waiting)).size,
          });
        }
      }, Effect.uninterruptible);

      const drain = Effect.gen(function* () {
        yield* Deferred.succeed(shutdown, undefined);
        const current = yield* TxRef.get(active);
        yield* Effect.logInfo("Engine drain started; no further Attempts will be admitted", {
          activeRunIds: [...current.keys()],
        });
        if (current.size === 0) yield* Deferred.succeed(empty, undefined);
        yield* Deferred.await(empty);
        yield* Effect.logInfo("Engine drain completed; all admitted Attempts settled");
      }).pipe(Effect.withSpan("AttemptAdmission.drain"));

      const enterPhase = Effect.fn("AttemptAdmission.enterPhase")(function* (
        runId: RunId,
        phase: AttemptPhase,
      ) {
        yield* Effect.annotateCurrentSpan({ runId, phase });
        const entered = yield* TxRef.modify(active, (current) =>
          current.has(runId) && current.get(runId) !== phase
            ? [true, new Map(current).set(runId, phase)]
            : [false, current],
        );
        if (entered) yield* Effect.logDebug("The Attempt entered a phase", { runId, phase });
      });

      const handover = Effect.fn("AttemptAdmission.handover")(function* (
        limit: Duration.Input,
        meanwhile: Effect.Effect<void>,
      ) {
        yield* Deferred.succeed(shutdown, undefined);
        const named = (phases: ReadonlyMap<RunId, AttemptPhase>) =>
          [...phases].map(([runId, phase]) => ({ runId, phase }));
        const admitted = yield* TxRef.get(active);
        yield* Effect.logInfo(
          "Engine handover started; it waits for the short phases of admitted Attempts",
          { attempts: named(admitted) },
        );
        const noneShort = Effect.gen(function* () {
          const current = yield* TxRef.get(active);
          if ([...current.values()].some(isShort)) return yield* Effect.txRetry;
        });
        // An agent can finish during `meanwhile`, so the phases count only after it.
        const settled = yield* meanwhile.pipe(
          Effect.andThen(Effect.tx(noneShort)),
          Effect.timeoutOption(limit),
        );
        const left = yield* TxRef.get(active);
        const attempts = named(left);
        yield* Option.isSome(settled)
          ? Effect.logInfo("Engine handover completed; the next start resumes these Attempts", {
              attempts,
            })
          : Effect.logWarning(
              "Engine handover reached its limit; the stop interrupts Attempts in a short phase",
              { attempts },
            );
      });

      return {
        withAttempt,
        enterPhase,
        recorded: (runId: RunId, envelope: AttemptChannel.Envelope) =>
          Option.match(phaseAfter(envelope), {
            onNone: () => Effect.void,
            onSome: (phase) => enterPhase(runId, phase),
          }),
        reattached: ({ id, loop }: Pick<Run, "id" | "loop">, phase: AttemptPhase) =>
          enterPhase(id, phase).pipe(
            Effect.andThen(
              bus.publish([{ audience: { _tag: "Loop", loop }, target: { kind: "run", id } }]),
            ),
          ),
        phases: TxRef.get(active),
        drain,
        handover,
        deferForUpgrade: (target: ReleaseVersion) => Effect.asVoid(waitForUpgrade(target)),
        waitForUpgrade: (target: ReleaseVersion) =>
          waitForUpgrade(target).pipe(Effect.flatMap(Deferred.await)),
        cancelUpgrade: cancelUpgrade(),
        upgradeDrain: Effect.gen(function* () {
          const { upgrade } = yield* Ref.get(gate);
          const runIds = [...(yield* Ref.get(waiting))];
          return Option.map(upgrade, ({ wait }) => UpgradeDrain.make({ wait, runIds }));
        }),
      };
    }),
  );
}
