import type { NavigationView } from "@usine/api/overview";
import type { StalledItemView } from "@usine/api/desk";
import { Option } from "effect";
import { FillCell } from "~/components/fill-cell";
import { ItemHeading } from "~/components/item/heading";
import { itemIdentity, useOverview } from "~/components/item/identity";
import { useIsMobile } from "~/hooks/use-mobile";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { StallAction } from "~/components/stall/action";
import { stallSentence } from "~/lib/stall/strings";
import { stallRun } from "~/lib/tasks/model";
import { EmptyLine, RunPageLink, RunRow } from "~/components/overview/section";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

type StalledRowProps = {
  readonly stalled: StalledItemView;
  readonly overview: NavigationView | undefined;
  readonly now: number;
  readonly readOnly: boolean;
  /** Whether to render the row as a single cell, as below the `md` breakpoint. */
  readonly narrow: boolean;
};

const StalledRow = ({ stalled, overview, now, readOnly, narrow }: StalledRowProps) => {
  const harnessLabel = useHarnessLabel();
  const run = stallRun(stalled);
  const { origin } = itemIdentity(overview, stalled.item);
  const title = (
    <ItemHeading
      variant="row"
      item={Option.some(origin)}
      title={origin.title}
      linked={run === null}
      tooltip={run === null}
    />
  );
  const item =
    run === null ? (
      title
    ) : (
      <RunPageLink run={run} title={origin.title}>
        {title}
      </RunPageLink>
    );
  const action = <StallAction stalled={stalled} readOnly={readOnly} appearance="row" />;
  const sentence = stallSentence(stalled, now, harnessLabel);
  if (narrow)
    return (
      <RunRow run={run}>
        <FillCell size="roomy" className="align-top whitespace-normal">
          {item}
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{stalled.loop}</p>
          <p className="mt-1 text-sm text-foreground/90">{sentence}</p>
          <div className="-ml-2.5 empty:hidden [&>span]:items-start">{action}</div>
        </FillCell>
      </RunRow>
    );
  return (
    <RunRow run={run}>
      <TableCell size="roomy" className="w-2/5 max-w-0 align-top whitespace-normal">
        {item}
      </TableCell>
      <TableCell size="roomy" className="align-top">
        {stalled.loop}
      </TableCell>
      <TableCell size="roomy" tone="subtle" className="w-3/5 align-top whitespace-normal">
        {sentence}
      </TableCell>
      <TableCell className="text-right align-top">{action}</TableCell>
    </RunRow>
  );
};

type NotMovingProps = {
  readonly stalled: ReadonlyArray<StalledItemView>;
  readonly now: number;
  readonly readOnly: boolean;
  readonly polled: boolean;
};

/**
 * Renders the matched Items with no running Attempt; a row whose reason references a Run opens it.
 * `readOnly` hides the actions during setup; `polled` is false until the first repository poll ends.
 */
export const NotMoving = ({ stalled, now, readOnly, polled }: NotMovingProps) => {
  const narrow = useIsMobile();
  const overview = useOverview();
  if (stalled.length === 0)
    return <EmptyLine>{polled ? "Nothing stalled" : "Not checked yet"}</EmptyLine>;
  return (
    <div className="-mx-2">
      <Table>
        <TableHeader>
          <TableRow variant="static">
            <TableHead>Item</TableHead>
            {!narrow && (
              <>
                <TableHead>Loop</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>
                  <span className="sr-only">Action</span>
                </TableHead>
              </>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {stalled.map((entry) => (
            <StalledRow
              key={`${entry.loop}:${entry.item.itemKey}`}
              stalled={entry}
              overview={overview}
              now={now}
              readOnly={readOnly}
              narrow={narrow}
            />
          ))}
        </TableBody>
      </Table>
    </div>
  );
};
