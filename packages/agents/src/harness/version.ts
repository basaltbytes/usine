import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { type Brand, Effect, Option, Order, Schema } from "effect";
import type { HarnessDescriptor } from "./harness.ts";
import type { ProbeTarget } from "./runtime.ts";

/** A release of a CLI. */
export class Release extends Schema.Class<Release, Brand.Brand<"@usine/agents/harness/Release">>(
  "@usine/agents/Release",
)({
  major: Schema.Natural,
  minor: Schema.Natural,
  patch: Schema.Natural,
  /** The part after the hyphen, such as `beta.1`. */
  prerelease: Schema.Option(Schema.NonEmptyString),
}) {
  /** The release as the CLI prints it, such as `0.164.0-beta.1`. */
  get text(): string {
    const suffix = Option.match(this.prerelease, { onNone: () => "", onSome: (it) => `-${it}` });
    return `${this.major}.${this.minor}.${this.patch}${suffix}`;
  }
}

const RELEASE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/u;

/** Returns the first release in `text`, such as a CLI's `--version` output, or `None`. */
export const releaseOf = (text: string): Option.Option<Release> =>
  Option.flatMap(Option.fromNullishOr(RELEASE.exec(text)), ([, major, minor, patch, prerelease]) =>
    Release.makeOption({
      major: Number(major),
      minor: Number(minor),
      patch: Number(patch),
      prerelease: Option.fromNullishOr(prerelease),
    }),
  );

/** Returns the release that `text` is, or `None` if `text` has anything else. */
export const exactReleaseOf = (text: string): Option.Option<Release> =>
  Option.filter(releaseOf(text), (release) => release.text === text);

/**
 * Orders releases from oldest to newest. A prerelease is older than its release, and equal to the
 * release's other prereleases.
 */
export const releaseOrder: Order.Order<Release> = Order.combineAll([
  Order.mapInput(Order.Number, ({ major }: Release) => major),
  Order.mapInput(Order.Number, ({ minor }: Release) => minor),
  Order.mapInput(Order.Number, ({ patch }: Release) => patch),
  Order.mapInput(Order.Boolean, ({ prerelease }: Release) => Option.isNone(prerelease)),
]);

/** Returns whether `installed` is `minimum` or a later release, and `false` if either is unknown. */
export const meetsMinimum = (
  installed: Option.Option<Release>,
  minimum: Option.Option<Release>,
): boolean =>
  Option.exists(Option.all([installed, minimum]), ([release, oldest]) =>
    Order.isGreaterThanOrEqualTo(releaseOrder)(release, oldest),
  );

/**
 * Refuses a CLI whose `installed` release is older than the harness's minimum, or unknown. Call it
 * where the user installs and updates the CLI, so that usine requires no exact version there.
 */
export const requireMinimumVersion = Effect.fn("HarnessPreflight.minimumVersion")(function* (
  { id, label, worker }: HarnessDescriptor,
  target: ProbeTarget,
  installed: Option.Option<Release>,
) {
  yield* Effect.annotateCurrentSpan({
    harness: id,
    worker: target.worker,
    placement: target.placement,
  });
  const minimum = worker.minimumVersion;
  if (Option.isNone(minimum)) return;
  if (meetsMinimum(installed, releaseOf(minimum.value))) return;
  const version = Option.map(installed, ({ text }) => text);
  yield* Effect.logWarning("The installed harness is older than usine needs", {
    harness: id,
    worker: target.worker,
    placement: target.placement,
    version: Option.getOrElse(version, () => "unknown"),
    minimum: minimum.value,
  });
  return yield* HarnessUnavailableError.make({
    harness: id,
    capability: "version",
    message: `${target.placement === "computer" ? "This computer" : "The worker"} has ${label} ${Option.getOrElse(version, () => "of an unknown version")}. Update it to ${minimum.value} or later.`,
  });
});
