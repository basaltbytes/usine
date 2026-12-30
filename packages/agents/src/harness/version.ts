import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { Effect, Option } from "effect";
import type { HarnessDescriptor } from "./harness.ts";
import type { ProbeTarget } from "./runtime.ts";

const RELEASE = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/u;

/** Returns the release in the output of a CLI's `--version`, or `None` when it names none. */
export const releaseOf = (output: string): Option.Option<string> =>
  Option.fromNullishOr(RELEASE.exec(output)?.[0]);

/**
 * Returns whether `output` of a CLI's `--version` names the release `minimum` or a later one. A
 * prerelease of `minimum` is older than it.
 */
export const meetsMinimum = (output: string, minimum: string): boolean => {
  const [installed, oldest] = [RELEASE.exec(output), RELEASE.exec(minimum)];
  if (installed === null || oldest === null) return false;
  for (const part of [1, 2, 3]) {
    const difference = Number(installed[part]) - Number(oldest[part]);
    if (difference !== 0) return difference > 0;
  }
  return installed[4] === undefined;
};

/**
 * Refuses a CLI whose `installed` release is older than the harness's minimum, or unknown. Call it
 * where the user installs and updates the CLI, so that usine requires no exact version there.
 */
export const requireMinimumVersion = Effect.fn("HarnessPreflight.minimumVersion")(function* (
  { id, label, worker }: HarnessDescriptor,
  target: ProbeTarget,
  installed: Option.Option<string>,
) {
  yield* Effect.annotateCurrentSpan({
    harness: id,
    worker: target.worker,
    placement: target.placement,
  });
  const minimum = worker.minimumVersion;
  if (Option.isNone(minimum)) return;
  if (Option.exists(installed, (release) => meetsMinimum(release, minimum.value))) return;
  yield* Effect.logWarning("The installed harness is older than usine needs", {
    harness: id,
    worker: target.worker,
    placement: target.placement,
    version: Option.getOrElse(installed, () => "unknown"),
    minimum: minimum.value,
  });
  return yield* HarnessUnavailableError.make({
    harness: id,
    capability: "version",
    message: `${target.placement === "computer" ? "This computer" : "The worker"} has ${label} ${Option.getOrElse(installed, () => "of an unknown version")}. Update it to ${minimum.value} or later.`,
  });
});
