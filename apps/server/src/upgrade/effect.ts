import { RestartEffect, UpgradeEffect } from "@usine/api/upgrade";
import type { RunId } from "@usine/core/run";
import { type AttemptPhase, isShort } from "@usine/engine/engine";

const reasons = {
  preparing: "It prepares its checkout, and the restart waits until its agent runs.",
  reattaching: "It resumes after an earlier restart, and this restart waits until it has resumed.",
  running: "Its agent runs, so its command in progress stops and it resumes after the restart.",
  finishing: "It stores its results, and the restart waits until they are stored.",
} satisfies Record<AttemptPhase, string>;

/** Returns what a restart now does to each attempt of `phases`, and why. */
export const restartEffects = (
  phases: ReadonlyMap<RunId, AttemptPhase>,
): ReadonlyArray<RestartEffect> =>
  [...phases].map(([run, phase]) =>
    RestartEffect.make({
      run,
      effect: isShort(phase) ? "waits" : "resumes",
      reason: reasons[phase],
    }),
  );

const attempts = (count: number, one: string, other: string) =>
  count === 1 ? `1 attempt ${one}` : `${count} attempts ${other}`;

/** Returns the sentences that say what an upgrade does to the attempts of `effects`. */
export const upgradeEffect = (effects: ReadonlyArray<RestartEffect>): UpgradeEffect => {
  if (effects.length === 0)
    return UpgradeEffect.make({
      now: "No attempt is running.",
      idle: "No attempt is running, so the upgrade starts at once.",
    });
  const waits = effects.filter(({ effect }) => effect === "waits").length;
  const resumes = effects.length - waits;
  const now = [
    ...(resumes === 0
      ? []
      : [
          `${attempts(resumes, "stops its current command and resumes", "stop their current command and resume")}.`,
        ]),
    ...(waits === 0
      ? []
      : [
          `The restart waits at most 5 minutes for ${attempts(waits, "that starts or finishes", "that start or finish")}.`,
        ]),
  ];
  return UpgradeEffect.make({
    now: now.join(" "),
    idle: `The upgrade waits until ${attempts(effects.length, "finishes", "finish")}, which can take hours, and no other attempt starts until then.`,
  });
};
