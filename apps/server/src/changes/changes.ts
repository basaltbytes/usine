import { audienceScope, authorize, expandTarget } from "./policy.ts";
import { ChangeAccess } from "./access.ts";
import type { PermissionGrant } from "@usine/core/access";
import { ChangeBus, type ScopedChange, type ChangeTarget } from "@usine/core/changes";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { ChangeNotice } from "@usine/api/changes";
import {
  Brand,
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Ref,
  Stream,
  Schema,
  SubscriptionRef,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

/** The stream's routes closed, so it runs no further credential check. */
class ChangeStreamClosed extends Schema.TaggedError<
  ChangeStreamClosed,
  Brand.Brand<"@usine/server/changes/changes/ChangeStreamClosed">
>()("ChangeStreamClosed", {}) {}

/** The comment that ends the last frame of a stream whose member's permissions changed. */
const ENDED = ": permissions changed\n\n";

interface Checks {
  readonly closed: boolean;
  /** The credential checks in progress. */
  readonly running: number;
}

const makeChanges = Effect.gen(function* () {
  const bus = yield* ChangeBus;
  const instances = yield* Effect.serviceOption(CurrentInstance);
  const closing = yield* Deferred.make<void>();
  const checks = yield* SubscriptionRef.make<Checks>({ closed: false, running: 0 });
  const endStreams = Effect.fn("Http.changes.endStreams")(function* () {
    const { running } = yield* SubscriptionRef.getAndUpdate(checks, (current) => ({
      ...current,
      closed: true,
    }));
    yield* Deferred.succeed(closing, undefined);
    yield* Effect.annotateCurrentSpan({ checksInProgress: running });
    yield* SubscriptionRef.changes(checks).pipe(
      Stream.filter((current) => current.running === 0),
      Stream.take(1),
      Stream.runDrain,
    );
    yield* Effect.logInfo("Change streams stopped because their routes closed", {
      checksInProgress: running,
    });
  });
  // When the routes close, streams stop checking credentials and end, before the stores that
  // `ChangeAccess` reads close.
  yield* Effect.addFinalizer(() => endStreams());
  const stream = Effect.fn("Http.changes")(function* (
    request: HttpServerRequest.HttpServerRequest,
    grants: ReadonlyArray<PermissionGrant>,
  ) {
    const access = yield* ChangeAccess;
    // Fails with `ChangeStreamClosed`, without a check, once the routes have closed.
    const verify = Effect.acquireUseRelease(
      Effect.flatten(
        SubscriptionRef.modify(
          checks,
          (current): [Effect.Effect<void, ChangeStreamClosed>, Checks] =>
            current.closed
              ? [Effect.fail(ChangeStreamClosed.make({})), current]
              : [Effect.void, { ...current, running: current.running + 1 }],
        ),
      ),
      () => access,
      () =>
        SubscriptionRef.update(checks, (current) => ({
          ...current,
          running: current.running - 1,
        })),
    );
    const targets = Effect.fn("Http.changes.authorizedTargets")(function* (
      changes: ReadonlyArray<ScopedChange>,
    ) {
      const projects = Option.isSome(instances) ? (yield* instances.value.get).config.projects : [];
      const result = new Map<string, ChangeTarget>();
      const add = (target: ChangeTarget) => result.set(`${target.kind}:${target.id}`, target);
      for (const { audience, target } of changes) {
        const scope = audienceScope(audience, projects);
        if (!authorize(grants, scope)) continue;
        const project = scope._tag === "Project" ? Option.some(scope.project) : Option.none();
        for (const expanded of expandTarget(target, project)) add(expanded);
      }
      return [...result.values()];
    });
    const supplied = request.headers["last-event-id"];
    yield* Effect.logDebug("Change stream opened", { resume: supplied ?? "initial" });
    const frames = Stream.unwrap(
      Effect.gen(function* () {
        const { revision, history, live } = yield* bus.open;
        const suppliedCursor = supplied === undefined ? NaN : Number(supplied);
        const cursor = yield* Ref.make(suppliedCursor);
        const oldest = history[0]?.revision ?? revision + 1;
        const reset =
          !Number.isSafeInteger(suppliedCursor) ||
          suppliedCursor < oldest - 1 ||
          suppliedCursor > revision;
        const frame = (notice: ChangeNotice) =>
          Schema.encodeEffect(Schema.fromJsonString(ChangeNotice))(notice).pipe(
            Effect.orDie,
            Effect.map((data) => `id: ${notice.revision}\nevent: change\ndata: ${data}\n\n`),
          );
        /**
         * Sends a reset at `revision` and ends the stream: the member's permissions changed, so
         * each read the client holds, with its `can` entries, may answer differently.
         */
        const resetFor = Effect.fn("Http.changes.resetForPermissions")(function* (
          revision: number,
        ) {
          yield* Ref.set(cursor, revision);
          yield* Effect.logInfo("Change stream reset because the member's permissions changed", {
            revision,
          });
          return (yield* frame(ChangeNotice.make({ revision, reset: true, changes: [] }))) + ENDED;
        });
        /** Whether the stream's permissions changed; fails when its credential is no longer valid. */
        const permissionsChanged = verify.pipe(
          Effect.as(false),
          Effect.catchTag("PermissionsChanged", () => Effect.succeed(true)),
        );
        const send = Effect.fn("Http.changes.send")(function* (notice: (typeof history)[number]) {
          const previous = yield* Ref.get(cursor);
          if (notice.revision <= previous) return "";
          yield* Effect.annotateCurrentSpan({ revision: notice.revision });
          if (yield* permissionsChanged) return yield* resetFor(notice.revision);
          const gap = notice.revision > previous + 1;
          yield* Ref.set(cursor, notice.revision);
          const changes = gap ? [] : yield* targets(notice.changes);
          if (!gap && changes.length === 0) return "";
          yield* Effect.logDebug("Change notice sent", {
            revision: notice.revision,
            reset: gap,
            targets: changes.length,
          });
          return yield* frame(
            ChangeNotice.make({ revision: notice.revision, reset: gap, changes }),
          );
        });
        const initial = reset
          ? Effect.gen(function* () {
              yield* verify;
              yield* Ref.set(cursor, revision);
              yield* Effect.logDebug("Change stream reset", {
                revision,
                resume: supplied ?? "initial",
              });
              return (
                (yield* frame(ChangeNotice.make({ revision, reset: true, changes: [] }))) +
                ": heartbeat\n\n"
              );
            })
          : Effect.forEach(
              history.filter((notice) => notice.revision > suppliedCursor),
              send,
            ).pipe(Effect.map((frames) => frames.join("") + ": heartbeat\n\n"));
        // Fails with `ChangeStreamClosed` when the routes close, which ends the merge with `live`.
        const heartbeat = closing.pipe(
          Deferred.await,
          Effect.andThen(Effect.fail(ChangeStreamClosed.make({}))),
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () =>
              Effect.flatMap(permissionsChanged, (changed) =>
                changed
                  ? Effect.flatMap(Ref.get(cursor), resetFor)
                  : Effect.succeed(": heartbeat\n\n"),
              ),
          }),
          Stream.fromEffectRepeat,
        );
        return Stream.concat(
          Stream.fromEffect(initial),
          Stream.merge(live.pipe(Stream.mapEffect(send)), heartbeat),
        ).pipe(
          Stream.takeUntil((frame) => frame.endsWith(ENDED)),
          Stream.catchTag("ChangeStreamClosed", () =>
            cursor.pipe(
              Ref.get,
              Effect.flatMap((current) =>
                Effect.logInfo("Change stream ended because its routes closed", {
                  resume: Number.isSafeInteger(current) ? current : "initial",
                }),
              ),
              Stream.fromEffectDrain,
            ),
          ),
        );
      }),
    ).pipe(
      Stream.filter((frame) => frame.length > 0),
      Stream.tapError((error) =>
        Effect.logWarning("Change stream closed after credential validation failed", { error }),
      ),
      Stream.encodeText,
    );
    return HttpServerResponse.stream(frames, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  });
  return { stream };
});

export class Changes extends Context.Service<Changes, Effect.Success<typeof makeChanges>>()(
  "@usine/server/changes/changes",
) {
  static readonly layer = Layer.effect(Changes, makeChanges);
}
