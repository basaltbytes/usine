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
 * Refuses a CLI on a member's computer whose `--version` printed an older release than the
 * harness's minimum. Members install and update the CLI there, so usine requires no exact version.
 */
export const requireMinimumVersion = Effect.fn("HarnessPreflight.minimumVersion")(function* (
  { id, label, worker }: HarnessDescriptor,
  target: ProbeTarget,
  output: string,
) {
  const minimum = worker.minimumVersion;
  if (target.placement !== "computer" || Option.isNone(minimum)) return;
  if (meetsMinimum(output, minimum.value)) return;
  yield* Effect.logWarning("Harness on this computer is older than usine needs", {
    harness: id,
    version: Option.getOrElse(releaseOf(output), () => "unknown"),
    minimum: minimum.value,
  });
  return yield* HarnessUnavailableError.make({
    harness: id,
    capability: "version",
    message: `This computer has ${label} ${Option.getOrElse(releaseOf(output), () => "of an unknown version")}. Update it to ${minimum.value} or later.`,
  });
});
