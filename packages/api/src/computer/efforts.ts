import { type Effort, EFFORTS } from "@usine/core/agent/brain";
import choices from "./efforts.json" with { type: "json" };

/**
 * The efforts that a member can choose for a turn on a computer, with the name that both apps show.
 * The desktop app reads `efforts.json` at build time.
 */
export const effortChoices = EFFORTS.flatMap((id) => {
  const choice = choices.find((entry) => entry.id === id);
  return choice === undefined ? [] : [{ id, label: choice.label }];
});

/** Returns the name of `effort`, or its ID when no member can choose it. */
export const effortLabel = (effort: Effort): string =>
  effortChoices.find(({ id }) => id === effort)?.label ?? effort;
