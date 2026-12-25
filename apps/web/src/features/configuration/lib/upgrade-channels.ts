import { UpgradeChannel } from "@usine/core/upgrade";

/** The name that users see for each npm release tag. */
export const upgradeChannelNames = {
  latest: "Stable",
  next: "Pre-release",
} as const satisfies Record<UpgradeChannel, string>;

/** The channels as the choices of a select. */
export const upgradeChannelChoices = UpgradeChannel.literals.map((value) => ({
  value,
  label: upgradeChannelNames[value],
}));
