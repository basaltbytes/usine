import type { StalledItemView } from "@usine/api/desk";
import { ActionButton } from "~/components/display/action-button";
import { useCallOperation } from "~/hooks/use-call-operation";

/** The placement: at the end of a desk row, or under the reason on a Board card. */
type StallActionAppearance = "row" | "card";

type StallActionProps = {
  readonly stalled: StalledItemView;
  readonly readOnly: boolean;
  readonly appearance: StallActionAppearance;
};

/**
 * Renders the action that the server picked to unblock a stalled Item, such as Approve or Retry,
 * from its block, or nothing if there is none or `readOnly` is set. A refused action is disabled
 * with its reason.
 */
export const StallAction = ({ stalled, readOnly, appearance }: StallActionProps) => {
  const call = useCallOperation();
  if (readOnly || stalled.action === null) return null;
  return appearance === "row" ? (
    // A reason or a refusal wraps under the button instead of widening the desk's last column.
    <span className="inline-flex max-w-56 justify-end text-left whitespace-normal">
      <ActionButton action={stalled.action} variant="ghost" call={call} />
    </span>
  ) : (
    // Above the card title's link, which covers the card.
    <span className="relative z-10">
      <ActionButton action={stalled.action} variant="outline" size="xs" call={call} />
    </span>
  );
};
