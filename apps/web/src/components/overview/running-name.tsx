import type { RunningAttemptView } from "@usine/api/desk";
import type { NavigationView } from "@usine/api/overview";
import { Option } from "effect";
import { ItemHeading } from "~/components/item/heading";
import { SourceItem } from "~/components/item/source";
import { RunPageLink } from "~/components/overview/section";
import { namesOf } from "~/lib/runs/running";

type RunningNameProps = {
  readonly running: Pick<RunningAttemptView, "run" | "item" | "source">;
  readonly overview: NavigationView | undefined;
};

/** Renders the item that names a running attempt, or its run's ID, as a link to the Run page. */
export const RunningName = ({ running, overview }: RunningNameProps) => {
  const { run } = running;
  const { item, source } = namesOf(overview, run.itemKey, running.item, running.source);
  return (
    <RunPageLink run={run} title={item?.title ?? source?.label}>
      {item !== null ? (
        <ItemHeading
          variant="row"
          item={Option.some(item)}
          title={item.title}
          linked={false}
          tooltip={false}
        />
      ) : source !== null ? (
        <span className="block truncate text-sm font-medium">
          <SourceItem item={source} linked={false} />
        </span>
      ) : (
        <span className="block truncate text-sm font-medium">
          Run <span className="font-mono text-xs">{run.id.slice(0, 8)}</span>
        </span>
      )}
    </RunPageLink>
  );
};
