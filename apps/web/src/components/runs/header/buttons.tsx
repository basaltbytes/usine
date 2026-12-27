import { ButtonAnchor } from "~/components/button-link";
import { ItemMark, type ItemRef } from "~/components/item/mark";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import type { HeaderActions } from "~/hooks/runs/header-actions";
import { actionLabel, type RunAction } from "~/lib/runs/intervention/action-plan";
import { pullRequestButton, runMenu } from "~/lib/runs/strings";

/** The buttons of a run's header, from the left, and the actions that its menu has instead. */
export interface PlacedActions {
  readonly buttons: ReadonlyArray<RunAction>;
  readonly pullRequest: ItemRef | null;
  readonly menu: ReadonlyArray<RunAction>;
}

/**
 * Places the actions of `plan`. The page has the secondary button, then the primary one; the drawer
 * has only the first of the plan. A `pullRequest` takes the place of Run again.
 */
export const placeActions = (
  { primary, secondary, more }: HeaderActions["plan"],
  placement: "page" | "drawer",
  pullRequest: ItemRef | null,
): PlacedActions => {
  const planned = [primary, secondary].flatMap((action) => (action === null ? [] : [action]));
  const shown = planned.filter(({ _tag }) => pullRequest === null || _tag !== "RunAgain");
  const buttons =
    placement === "page" ? [...shown].reverse() : pullRequest === null ? shown.slice(0, 1) : [];
  return {
    buttons,
    pullRequest,
    menu: [...planned.filter((action) => !buttons.includes(action)), ...more],
  };
};

type RunButtonsProps = {
  readonly placed: PlacedActions;
  readonly primary: RunAction | null;
  readonly size: "default" | "sm";
  readonly busy: boolean;
  readonly select: (action: RunAction) => void;
  /** Returns what an action does beyond its label. */
  readonly describe: (action: RunAction) => string | undefined;
};

/** Renders the buttons that a run's state calls for. */
export const RunButtons = ({
  placed: { buttons, pullRequest },
  primary,
  size,
  busy,
  select,
  describe,
}: RunButtonsProps) => (
  <>
    {buttons.map((action) => (
      <TextTooltip key={action._tag} text={describe(action)}>
        <Button
          variant={action === primary ? "default" : "outline"}
          size={size}
          disabled={busy}
          onClick={() => select(action)}
        >
          {actionLabel(action)}
        </Button>
      </TextTooltip>
    ))}
    {pullRequest !== null && (
      <ButtonAnchor
        variant="outline"
        size={size}
        href={pullRequest.url}
        target="_blank"
        rel="noreferrer"
        aria-label={runMenu.openPullRequest(pullRequest.number)}
      >
        <ItemMark item={pullRequest} linked={false} numbered={false} tooltip={false} />
        <span className="tabular-nums">{pullRequestButton(pullRequest.number)}</span>
      </ButtonAnchor>
    )}
  </>
);
