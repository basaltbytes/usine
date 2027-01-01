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

const running = (count: number) =>
  count === 1 ? "1 running attempt" : `${count} running attempts`;

/** Returns the sentences that say what an upgrade does to the attempts of `effects`. */
export const upgradeEffect = (effects: ReadonlyArray<RestartEffect>): UpgradeEffect => {
  if (effects.length === 0)
    return UpgradeEffect.make({
      now: "No running attempts.",
      idle: "Starts immediately.",
    });
  const waits = effects.filter(({ effect }) => effect === "waits").length;
  const resumes = effects.length - waits;
  const now = [
    ...(resumes === 0 ? [] : [`${running(resumes)} will be interrupted, then resume.`]),
    ...(waits === 0
      ? []
      : [
          `${waits === 1 ? "1 attempt has" : `${waits} attempts have`} up to 5 minutes to start or finish.`,
        ]),
  ];
  return UpgradeEffect.make({
    now: now.join(" "),
    idle: `Waits for ${running(effects.length)} to finish. No new attempts start until then.`,
  });
};
