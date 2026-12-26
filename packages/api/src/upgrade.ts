import {
  ReleaseVersion,
  UpgradeChannel,
  UpgradeMode,
  UpgradeRecord,
  UpgradeTiming,
} from "@usine/core/upgrade";
import { RunId } from "@usine/core/run";
import { type Brand, Effect, Schema } from "effect";

/** An operator request to install a release now, or after the running attempts finish. */
export class UpgradeRequest extends Schema.Class<
  UpgradeRequest,
  Brand.Brand<"@usine/api/upgrade/UpgradeRequest">
>("@usine/orchestrator/UpgradeRequest")({
  /**
   * `now`, the default, restarts with a short handover, and running attempts resume after it.
   * `idle` first waits until every running attempt finishes.
   */
  timing: UpgradeTiming.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("now" as const)),
    Schema.withConstructorDefault(Effect.succeed("now" as const)),
  ),
  /** The requested release version, or `None` to select the available release. */
  version: Schema.OptionFromOptionalKey(ReleaseVersion),
}) {}

/** What a restart now does to one running attempt. */
export class RestartEffect extends Schema.Class<
  RestartEffect,
  Brand.Brand<"@usine/api/upgrade/RestartEffect">
>("@usine/orchestrator/RestartEffect")({
  /** The run of the attempt. */
  run: RunId,
  /**
   * `resumes`: the attempt stops its command in progress and resumes after the restart. `waits`:
   * the restart first waits for a short phase of the attempt.
   */
  effect: Schema.Literals(["resumes", "waits"]),
  /** Why, as a sentence for members. */
  reason: Schema.NonEmptyString,
}) {}

/** What an upgrade does to the running attempts, as sentences for members. */
export class UpgradeEffect extends Schema.Class<
  UpgradeEffect,
  Brand.Brand<"@usine/api/upgrade/UpgradeEffect">
>("@usine/orchestrator/UpgradeEffect")({
  /** The effect of an upgrade with the timing `now`. */
  now: Schema.NonEmptyString,
  /** The effect of an upgrade with the timing `idle`. */
  idle: Schema.NonEmptyString,
}) {}

/** The running release and the availability, progress, and last result of an upgrade. */
export class UpgradeView extends Schema.Class<
  UpgradeView,
  Brand.Brand<"@usine/api/upgrade/UpgradeView">
>("@usine/orchestrator/UpgradeView")({
  /** The version string of the running server. */
  running: Schema.String,
  /** The selected release channel. */
  channel: UpgradeChannel,
  /** The upgrade policy: off, propose, or automatic. */
  mode: UpgradeMode,
  /** Whether this installation supports managed upgrades. */
  supported: Schema.Boolean,
  /** The release offered by the selected channel, or null without one. */
  available: Schema.NullOr(ReleaseVersion),
  /** The current upgrade state: idle, waiting for attempts, installing, or failed. */
  phase: Schema.Literals(["idle", "waiting", "installing", "failed"]),
  /** The requested version, including versions selected explicitly by the operator. */
  target: Schema.NullOr(ReleaseVersion).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The upgrade progress or failure detail, or null without a message. */
  message: Schema.NullOr(Schema.String),
  /** The last recorded upgrade result, or null before any result. */
  outcome: Schema.NullOr(UpgradeRecord),
  /** What a restart now does to each running attempt. */
  attempts: Schema.Array(RestartEffect).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /** What an upgrade does to the running attempts, or null when this server runs none. */
  effect: Schema.NullOr(UpgradeEffect).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
}) {}
