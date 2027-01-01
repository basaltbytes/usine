import { RestartEffect, UpgradeEffect } from "@usine/api/upgrade";
import type { RunId } from "@usine/core/run";
import { type AttemptPhase, isShort } from "@usine/engine/engine";

const reasons = {
  preparing: "Preparing checkout. Restart waits until the agent starts.",
  reattaching: "Reconnecting after an earlier restart. Restart waits until connected.",
  running: "Current command will stop and resume after restart.",
  finishing: "Saving results. Restart waits until saved.",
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

const countLabel = (count: number, one: string, other: string) =>
  count === 1 ? `1 ${one}` : `${count} ${other}`;

/** Returns the sentences that say what an upgrade does to the attempts of `effects`. */
export const upgradeEffect = (effects: ReadonlyArray<RestartEffect>): UpgradeEffect => {
  if (effects.length === 0)
    return UpgradeEffect.make({
      now: "No running attempts.",
      idle: "Starts immediately (no running attempts).",
    });
  const waits = effects.filter(({ effect }) => effect === "waits").length;
  const resumes = effects.length - waits;
  const now = [
    ...(resumes === 0
      ? []
      : [
          `${countLabel(resumes, "running attempt", "running attempts")} will pause and resume after restart.`,
        ]),
    ...(waits === 0
      ? []
      : [
          `Restart waits up to 5 minutes for ${countLabel(waits, "starting or finishing attempt", "starting or finishing attempts")}.`,
        ]),
  ];
  return UpgradeEffect.make({
    now: now.join(" "),
    idle: `Waits for ${countLabel(effects.length, "running attempt", "running attempts")} to finish before upgrading. No new attempts will start.`,
  });
};
