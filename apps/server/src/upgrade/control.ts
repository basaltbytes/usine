import { InstanceScope } from "@usine/core/access";
import { ChangeBus } from "@usine/core/changes";
import type { Settings } from "@usine/config/factory";
import { ReleaseVersion, UpgradeChannel, type UpgradeRecord } from "@usine/core/upgrade";
import { UpgradeRequest, UpgradeView } from "@usine/api/upgrade";
import {
  type Brand,
  Context,
  Effect,
  Equal,
  Fiber,
  Layer,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import type { RunId } from "@usine/core/run";
import type { AttemptPhase } from "@usine/engine/engine";
import { restartEffects, upgradeEffect } from "./effect.ts";
import { compareVersions } from "../instance/manifest.ts";
import { olderVersionRefusal } from "./older.ts";

export class UpgradeError extends Schema.TaggedError<
  UpgradeError,
  Brand.Brand<"@usine/server/upgrade/control/UpgradeError">
>("@usine/server/UpgradeError")("UpgradeError", { message: Schema.String }) {}

export interface UpgradePlatform {
  readonly lookup: (channel: UpgradeChannel) => Effect.Effect<ReleaseVersion, UpgradeError>;
  readonly checkDependencies: (target: ReleaseVersion) => Effect.Effect<void, UpgradeError>;
  readonly preflight: Effect.Effect<void, UpgradeError>;
  readonly launch: (target: ReleaseVersion) => Effect.Effect<void, UpgradeError>;
  readonly outcome: Effect.Effect<Option.Option<UpgradeRecord>, UpgradeError>;
}

interface UpgradeOptions {
  readonly running: string;
  readonly settings: Effect.Effect<Pick<Settings, "upgradeChannel" | "upgradeMode">>;
  readonly platform: Result.Result<UpgradePlatform, UpgradeError>;
  /** Starts no further attempt until `resume`, and doesn't wait for the running ones. */
  readonly defer: (target: ReleaseVersion) => Effect.Effect<void>;
  /** Waits until the running attempts finish. */
  readonly drain: (target: ReleaseVersion) => Effect.Effect<void>;
  readonly resume: Effect.Effect<void>;
  /** What each running attempt does now, or `None` when this server runs none. */
  readonly attempts: Effect.Effect<Option.Option<ReadonlyMap<RunId, AttemptPhase>>>;
}

export class ServerUpgrades extends Context.Service<
  ServerUpgrades,
  {
    readonly cancel: Effect.Effect<void, UpgradeError>;
    readonly checkNow: Effect.Effect<UpgradeView, UpgradeError>;
    readonly polling: Effect.Effect<never>;
    readonly status: Effect.Effect<UpgradeView, UpgradeError>;
    readonly request: (request: UpgradeRequest) => Effect.Effect<void, UpgradeError>;
  }
>()("@usine/server/upgrade/control/ServerUpgrades") {
  static readonly layer = (options: UpgradeOptions) =>
    Layer.effect(ServerUpgrades, makeUpgrades(options));
}

type CheckTrigger = "manual" | "scheduled";

type Progress =
  | { readonly phase: "idle" }
  | {
      readonly phase: "waiting";
      readonly target: ReleaseVersion;
      readonly fiber: Fiber.Fiber<void>;
    }
  | { readonly phase: "installing"; readonly target: ReleaseVersion }
  | { readonly phase: "failed"; readonly message: string };

class UpgradeCandidate extends Schema.Class<
  UpgradeCandidate,
  Brand.Brand<"@usine/server/upgrade/control/UpgradeCandidate">
>("@usine/server/UpgradeCandidate")({
  channel: UpgradeChannel,
  version: ReleaseVersion,
}) {}

export const makeUpgrades = Effect.fn("Server.makeUpgrades")(function* (options: UpgradeOptions) {
  const bus = yield* ChangeBus;
  const changed = bus.publish([
    { audience: InstanceScope.make(), target: { kind: "configuration", id: "instance" } },
  ]);
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const canceled = yield* Ref.make(Option.none<ReleaseVersion>());
  const available = yield* Ref.make(Option.none<UpgradeCandidate>());
  const availableFor = (channel: UpgradeChannel) =>
    Ref.get(available).pipe(
      Effect.map((candidate) =>
        candidate.pipe(
          Option.filter((checked) => checked.channel === channel),
          Option.map((checked) => checked.version),
        ),
      ),
    );
  const progress = yield* Ref.make<Progress>({ phase: "idle" });
  const outcome = Result.match(options.platform, {
    onFailure: () => Effect.succeed(Option.none<UpgradeRecord>()),
    onSuccess: (platform) => platform.outcome,
  });
  const status = Effect.fn("Server.upgradeStatus")(function* () {
    const settings = yield* options.settings;
    yield* Effect.annotateCurrentSpan({
      running: options.running,
      channel: settings.upgradeChannel,
      mode: settings.upgradeMode,
    });
    const result = yield* outcome;
    // A server that an upgrade started reads the record of the helper that still checks it.
    const state = Option.match(
      Option.filter(result, ({ status }) => status === "installing"),
      {
        onNone: () => Ref.getUnsafe(progress),
        onSome: ({ target }) => ({ phase: "installing" as const, target }),
      },
    );
    const phases = yield* options.attempts;
    const attempts = Option.match(phases, { onNone: () => [], onSome: restartEffects });
    const availableVersion =
      settings.upgradeMode === "off" ? Option.none() : yield* availableFor(settings.upgradeChannel);
    return UpgradeView.make({
      running: options.running,
      channel: settings.upgradeChannel,
      mode: settings.upgradeMode,
      supported: Result.isSuccess(options.platform),
      available: Option.getOrNull(availableVersion),
      phase: state.phase,
      target: state.phase === "waiting" || state.phase === "installing" ? state.target : null,
      message:
        state.phase === "failed"
          ? state.message
          : state.phase === "waiting"
            ? `Upgrading to ${state.target} after running attempts finish. No new attempts start until then.`
            : state.phase === "installing"
              ? `Upgrading to ${state.target}. Reconnects automatically after the restart.`
              : null,
      outcome: Option.getOrNull(result),
      attempts,
      effect: Option.isSome(phases) ? upgradeEffect(attempts) : null,
    });
  });

  // This process sees a failed record only when the helper failed before it stopped the server.
  const awaitOutcome = Effect.fn("Server.awaitUpgradeOutcome")(function* (target: ReleaseVersion) {
    yield* Effect.annotateCurrentSpan({ previous: options.running, target });
    const record = yield* outcome.pipe(
      Effect.delay("5 seconds"),
      Effect.tapError((error) =>
        Effect.logWarning("Could not read the upgrade outcome; reading it again", {
          previous: options.running,
          target,
          reason: error.message,
        }),
      ),
      Effect.retry(Schedule.forever),
      Effect.repeat({
        while: (current) =>
          Option.match(current, {
            onNone: () => true,
            onSome: ({ status }) => status === "installing",
          }),
      }),
    );
    if (
      Option.isSome(record) &&
      record.value.status === "failed" &&
      record.value.target === target
    ) {
      const { reason } = record.value;
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* options.resume;
          yield* Ref.set(progress, { phase: "idle" });
          yield* changed;
        }),
      );
      yield* Effect.logError("Server upgrade failed while the server ran; attempts resumed", {
        previous: options.running,
        target,
        reason,
      });
      return;
    }
    yield* Effect.logInfo("Server upgrade outcome recorded", {
      previous: options.running,
      target,
      outcome: record,
    });
  });

  const request = Effect.fn("Server.requestUpgrade")(
    function* (input: UpgradeRequest) {
      if (Result.isFailure(options.platform)) {
        yield* Effect.logWarning("Server upgrade request rejected", {
          running: options.running,
          reason: options.platform.failure.message,
        });
        return yield* options.platform.failure;
      }
      const platform = options.platform.success;
      const settings = yield* options.settings;
      const latest = yield* availableFor(settings.upgradeChannel);
      const target = Option.orElse(input.version, () => latest);
      if (Option.isNone(target)) {
        yield* Effect.logInfo(
          "Server upgrade request rejected without a current channel candidate",
          {
            previous: options.running,
            channel: settings.upgradeChannel,
            timing: input.timing,
          },
        );
        return yield* UpgradeError.make({ message: "No newer version is available." });
      }
      yield* Effect.annotateCurrentSpan({
        previous: options.running,
        target: target.value,
        timing: input.timing,
      });
      const refusal = Option.flatMap(
        Schema.decodeOption(ReleaseVersion)(options.running),
        (installed) => olderVersionRefusal(target.value, installed),
      );
      if (Option.isSome(refusal)) {
        yield* Effect.logInfo("Server upgrade request rejected for an older release", {
          previous: options.running,
          target: target.value,
          timing: input.timing,
        });
        return yield* UpgradeError.make({ message: refusal.value });
      }
      const result = yield* outcome;
      if (Option.exists(result, (record) => record.status === "installing")) {
        return yield* UpgradeError.make({ message: "An upgrade is already in progress." });
      }
      const { phase } = yield* Ref.get(progress);
      if (phase === "waiting" || phase === "installing")
        return yield* UpgradeError.make({
          message:
            phase === "waiting"
              ? "An upgrade is already waiting. Cancel it in Settings first."
              : "An upgrade is already in progress.",
        });
      yield* platform.preflight.pipe(
        Effect.andThen(platform.checkDependencies(target.value)),
        Effect.tapError((error) =>
          Effect.logWarning("Upgrade preflight failed before draining", {
            previous: options.running,
            target: target.value,
            reason: error.message,
          }),
        ),
      );
      const work = Effect.gen(function* () {
        yield* Effect.logInfo("Server upgrade requested", {
          previous: options.running,
          target: target.value,
          timing: input.timing,
        });
        if (input.timing === "idle") yield* options.drain(target.value);
        yield* lock.withPermit(
          Effect.gen(function* () {
            yield* Ref.set(progress, { phase: "installing", target: target.value });
            yield* changed;
            yield* platform.launch(target.value);
          }),
        );
        yield* awaitOutcome(target.value);
      }).pipe(
        Effect.catchTag("UpgradeError", (error) =>
          Effect.gen(function* () {
            yield* options.resume;
            yield* Ref.set(progress, { phase: "failed", message: error.message });
            yield* changed;
            yield* Effect.logError(
              "Server upgrade failed before it stopped the server; attempts resumed",
              {
                previous: options.running,
                target: target.value,
                reason: error.message,
              },
            );
          }),
        ),
      );
      // Before the request returns, so that no attempt starts after it with either timing.
      yield* options.defer(target.value);
      const fiber = yield* work.pipe(Effect.interruptible, Effect.forkIn(scope));
      yield* Ref.set(
        progress,
        input.timing === "idle"
          ? { phase: "waiting", target: target.value, fiber }
          : { phase: "installing", target: target.value },
      );
      yield* changed;
    },
    (effect) => lock.withPermit(Effect.uninterruptible(effect)),
  );

  const cancel = Effect.fn("Server.cancelUpgrade")(
    function* () {
      const current = yield* Ref.get(progress);
      if (current.phase !== "waiting") {
        yield* Effect.logInfo("Upgrade cancellation rejected", { phase: current.phase });
        return yield* UpgradeError.make({
          message: "No waiting upgrade to cancel. Installation may have started.",
        });
      }
      yield* Effect.annotateCurrentSpan({ target: current.target });
      yield* Fiber.interrupt(current.fiber);
      yield* options.resume;
      yield* Ref.set(canceled, Option.some(current.target));
      yield* Ref.set(progress, { phase: "idle" });
      yield* changed;
      yield* Effect.logInfo("Pending server upgrade canceled; deferred runs can resume", {
        target: current.target,
      });
    },
    (effect) => lock.withPermit(Effect.uninterruptible(effect)),
  );

  const publishCandidate = (candidate: Option.Option<UpgradeCandidate>) =>
    Ref.getAndSet(available, candidate).pipe(
      Effect.flatMap((previous) => (Equal.equals(previous, candidate) ? Effect.void : changed)),
      Effect.uninterruptible,
    );
  const checkLock = yield* Semaphore.make(1);
  const refresh = Effect.fn("Server.refreshUpgradeCandidate")(function* (trigger: CheckTrigger) {
    const { upgradeMode: mode, upgradeChannel: channel } = yield* options.settings;
    const fields = { trigger, mode, channel, previous: options.running };
    yield* Effect.annotateCurrentSpan(fields);
    if (mode === "off" || Result.isFailure(options.platform)) {
      yield* publishCandidate(Option.none());
      const log = trigger === "manual" ? Effect.logInfo : Effect.logDebug;
      yield* log("Server upgrade check skipped", {
        ...fields,
        result: "skipped",
        reason: Result.isFailure(options.platform)
          ? options.platform.failure.message
          : "Upgrades are off",
      });
      return Option.none<UpgradeCandidate>();
    }
    const target = yield* options.platform.success.lookup(channel);
    yield* Effect.annotateCurrentSpan({ target });
    const newer = compareVersions(target, options.running) > 0;
    if (newer) yield* options.platform.success.checkDependencies(target);
    const candidate = newer
      ? Option.some(UpgradeCandidate.make({ channel, version: target }))
      : Option.none();
    yield* publishCandidate(candidate);
    const completed = { ...fields, target, result: newer ? "newer" : "current" };
    yield* Effect.logInfo(
      "Server upgrade check completed",
      trigger === "manual" && newer && mode === "automatic"
        ? { ...completed, automaticInstall: "deferred until the next scheduled check" }
        : completed,
    );
    return candidate;
  });

  const scheduledCheck = Effect.fn("Server.checkUpgrade")(function* () {
    const candidate = yield* refresh("scheduled");
    if (Option.isNone(candidate)) return;
    const { version: target } = candidate.value;
    const result = yield* outcome;
    const blocked = Option.exists(
      result,
      (record) =>
        record.status === "installing" ||
        (record.target === target &&
          (record.status === "failed" ||
            (record.status === "rolled-back" && record.failureStage !== "install"))),
    );
    const currentSettings = yield* options.settings;
    if (
      currentSettings.upgradeMode === "automatic" &&
      (yield* Ref.get(progress)).phase === "idle" &&
      !blocked
    ) {
      const canceledVersion = yield* Ref.get(canceled);
      if (!Option.contains(canceledVersion, target)) {
        yield* Effect.logInfo("Automatic server upgrade requested", {
          previous: options.running,
          target,
          outcome: result,
        });
        yield* request(UpgradeRequest.make({ version: Option.none() }));
        return;
      }
    }
    const canceledVersion = yield* Ref.get(canceled);
    if (Option.contains(canceledVersion, target)) {
      yield* Effect.logInfo("Automatic upgrade skipped after operator cancellation", { target });
    } else if (blocked) {
      yield* Effect.logInfo("Automatic upgrade skipped after an unfinished or failed upgrade", {
        previous: options.running,
        target,
        outcome: result,
      });
    } else if (currentSettings.upgradeMode !== "automatic") {
      yield* Effect.logInfo("Automatic upgrade skipped for the current mode", {
        previous: options.running,
        target,
        mode: currentSettings.upgradeMode,
      });
    }
  });
  const logFailure = (trigger: CheckTrigger) => (error: UpgradeError) =>
    Effect.logWarning("Server upgrade check failed", {
      trigger,
      previous: options.running,
      reason: error.message,
    });
  const checkNow = checkLock.withPermit(
    refresh("manual").pipe(Effect.andThen(status()), Effect.tapError(logFailure("manual"))),
  );
  const check = () => checkLock.withPermit(scheduledCheck());
  const polling = check().pipe(
    Effect.catchTag("UpgradeError", logFailure("scheduled")),
    Effect.andThen(Effect.sleep("5 minutes")),
    Effect.forever,
  );
  return { status: status(), request, cancel: cancel(), check, checkNow, polling };
});
