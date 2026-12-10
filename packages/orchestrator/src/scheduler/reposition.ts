import type { ChangeBus } from "@usine/core/changes";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { PluginName } from "@usine/core/plugin";
import type { RunId } from "@usine/core/run";
import type { Submission } from "@usine/engine/engine";
import { Effect, Option, type Scope, Stream, TxPriorityQueue } from "effect";
import type { LeaseCandidate } from "../lease-order.ts";
import type { TriggerSources } from "../plugins/supervisor.ts";
import { positionFields, type RunPosition } from "./position.ts";

/** A queued reservation whose position waits for the plugin of its stream. */
export interface PositionedReservation extends LeaseCandidate {
  readonly runId: RunId;
  readonly loop: LoopName;
  readonly itemKey: ItemKey;
  readonly submission: Submission;
  /** The plugin whose labels `position` lacks, because it wasn't running. */
  readonly awaits: Option.Option<PluginName>;
  /** Shared by every copy of one reservation that the queue holds. */
  readonly state: unknown;
}

/** What `repositioner` reads and updates. */
export interface RepositionDependencies<R extends PositionedReservation> {
  readonly pending: TxPriorityQueue.TxPriorityQueue<R>;
  readonly positionOf: (runId: RunId, submission: Submission) => Effect.Effect<RunPosition>;
  readonly sources: Pick<TriggerSources["Service"], "attached" | "attachedChanges">;
  readonly bus: (typeof ChangeBus)["Service"];
}

/**
 * Returns how the scheduler reads again the position of the queued reservations that wait for a
 * plugin: `watch` reads them each time a plugin attaches, and `offered` reads one just after it is
 * queued, in case its plugin attached between its position's read and its offer.
 */
export const repositioner = <R extends PositionedReservation>({
  pending,
  positionOf,
  sources,
  bus,
}: RepositionDependencies<R>) => {
  /**
   * Reads again the position of each pending reservation that waits for a plugin of `attached`,
   * and puts it back in lease order with that position.
   */
  const reposition = Effect.fn("WorkerScheduler.reposition")(function* (
    attached: ReadonlySet<PluginName>,
  ) {
    const waiting = yield* TxPriorityQueue.toArray(pending).pipe(Effect.tx);
    const stale = waiting.filter(({ awaits }) =>
      Option.exists(awaits, (plugin) => attached.has(plugin)),
    );
    yield* Effect.forEach(
      stale,
      (reservation) =>
        Effect.gen(function* () {
          const moved: R = {
            ...reservation,
            ...(yield* positionOf(reservation.runId, reservation.submission)),
          };
          const outcome = yield* TxPriorityQueue.toArray(pending).pipe(
            Effect.flatMap((queued) =>
              queued.includes(reservation)
                ? TxPriorityQueue.removeIf(pending, (other) => other === reservation).pipe(
                    Effect.andThen(TxPriorityQueue.offer(pending, moved)),
                    Effect.as("Requeued" as const),
                  )
                : Effect.succeed(
                    queued.some(({ state }) => state === reservation.state)
                      ? ("Moved" as const)
                      : ("Left" as const),
                  ),
            ),
            Effect.tx,
          );
          const fields = {
            runId: reservation.runId,
            loop: reservation.loop,
            itemKey: reservation.itemKey,
            plugin: Option.getOrUndefined(reservation.awaits),
          };
          if (outcome === "Moved") {
            return yield* Effect.logInfo(
              "Another reposition already read the queued Run's position again; the Run keeps that position",
              fields,
            );
          }
          if (outcome === "Left") {
            return yield* Effect.logInfo(
              "The Run left the queue before its position was read again",
              fields,
            );
          }
          yield* Effect.logInfo(
            "The plugin of a queued Run's stream runs; the Run waits with the position it now reads",
            { ...fields, ...positionFields(moved.position) },
          );
          yield* bus.publish([
            {
              audience: { _tag: "Loop", loop: reservation.loop },
              target: { kind: "run", id: reservation.runId },
            },
          ]);
        }),
      { discard: true },
    );
  });

  /** Reads the waiting positions again after each attach or detach, until the scope closes. */
  const watch: Effect.Effect<void, never, Scope.Scope> = sources.attachedChanges.pipe(
    Stream.runForEach(reposition),
    Effect.forkScoped,
    Effect.asVoid,
  );

  /**
   * Reads `reservation`'s position again, in `scope`, when it waits for a plugin: the plugin may
   * have attached after the position was read and before `reservation` was queued, when `watch`
   * didn't find it.
   */
  const offered = Effect.fn("WorkerScheduler.repositionOffered")(function* (
    reservation: R,
    scope: Scope.Scope,
  ) {
    if (Option.isNone(reservation.awaits)) return;
    const attached = yield* sources.attached;
    yield* Effect.forkIn(reposition(attached), scope);
  });

  return { watch, offered };
};
