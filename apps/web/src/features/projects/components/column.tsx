import { useInfiniteQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { laneItemsQuery } from "~/features/projects/queries";
import { ProjectId } from "@usine/core/project";

import { usePageCommands } from "~/components/command-palette/context";
import { loadingTasks, retryTasks, laneFoldCommand } from "~/lib/projects/strings";
import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { ArrowsInLineHorizontalIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import type { BoardLaneView, BoardTaskView } from "@usine/api/board";
import type { StalledItemView } from "@usine/api/desk";
import { useCallback, useEffect, useRef } from "react";
import { LabelBadge } from "~/components/label-badge";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useKeptScroll } from "~/hooks/use-kept-scroll";
import { useScrollEdges } from "~/hooks/use-scroll-edges";
import { cn } from "~/lib/utils";
import { BoardCard } from "~/features/projects/components/card/card";
import { type LabelCatalog } from "~/lib/projects/card";
import { FlowArrow, type LaneFlow } from "~/features/projects/components/flow";
import type { BoardMoveProgress } from "~/hooks/projects/moves";
import { useLaneFold } from "~/features/projects/hooks/fold";
import { foldableLane } from "~/features/projects/lib/board";
import { TextTooltip } from "~/components/text-tooltip";

type LaneSourcesProps = {
  readonly sources: BoardLaneView["sources"];
  readonly catalog: LabelCatalog;
};

const LaneSources = ({ sources, catalog }: LaneSourcesProps) => (
  <ul aria-label="Lane sources" className="flex flex-wrap gap-1">
    {sources.map((source) => (
      <li
        key={"label" in source ? `label:${source.label}` : `state:${source.state}`}
        className="flex"
      >
        {"label" in source ? (
          <LabelBadge name={source.label} label={catalog.get(source.label)} />
        ) : (
          <Badge variant="muted-outline">{source.state}</Badge>
        )}
      </li>
    ))}
  </ul>
);

type LaneRailProps = { readonly lane: BoardLaneView; readonly open: () => void };

const LaneRail = ({ lane, open }: LaneRailProps) => (
  <section aria-label={`${lane.name} lane`} className="w-10 shrink-0">
    <TextTooltip text={`Open ${lane.name}`}>
      <button
        type="button"
        aria-expanded={false}
        onClick={open}
        className="flex h-full min-h-40 w-full items-start justify-center rounded-lg bg-card/60 ring-1 ring-border transition-colors outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
      >
        <span className="sticky top-0 flex flex-col-reverse items-center gap-2 py-3">
          <span className="max-h-60 truncate text-sm font-semibold [writing-mode:vertical-rl]">
            {lane.name}
          </span>{" "}
          <span className="text-sm text-muted-foreground tabular-nums">{lane.totalItems}</span>
        </span>
      </button>
    </TextTooltip>
  </section>
);

type BoardColumnProps = {
  readonly project?: ProjectId | undefined;
  readonly showRepository?: boolean | undefined;
  readonly lane: BoardLaneView;
  /** Whether the board read counted the lane, so the column reads its cards page by page. */
  readonly paged: boolean;
  readonly lanes: ReadonlyArray<BoardLaneView>;
  readonly flow: LaneFlow | undefined;
  readonly catalog: LabelCatalog;
  readonly targeted: boolean;
  readonly pending: boolean;
  readonly readOnly: boolean;
  readonly moves: ReadonlyArray<BoardMoveProgress>;
  readonly stallOf: (task: BoardTaskView) => StalledItemView | null;
  readonly openRun: (runId: RunId) => void;
  readonly onMove: (item: BoardTaskView, lane: BoardLaneView) => void;
};

/** `stallOf` returns a Task's stall reason, if any; `readOnly` hides the actions during setup. */
export const BoardColumn = ({
  project,
  showRepository,
  lane,
  paged,
  lanes,
  flow,
  catalog,
  targeted,
  pending,
  readOnly,
  moves,
  stallOf,
  openRun,
  onMove,
}: BoardColumnProps) => {
  const foldable = foldableLane(lane);
  const [folded, setFolded] = useLaneFold(project, lane);
  const writable = lane._tag === "WritableBoardLane";
  const { setNodeRef } = useDroppable({ id: lane.id, disabled: !writable || pending });
  const targets = lanes.filter(
    (other) => other._tag === "WritableBoardLane" && other.id !== lane.id,
  );
  const history = useInfiniteQuery({
    ...laneItemsQuery(project ?? ProjectId.make("missing"), lane.id),
    enabled: project !== undefined && paged && !folded,
  });
  const items = lane.items;
  const count = lane.totalItems;
  const scroll = useRef<HTMLDivElement | null>(null);
  const { keep, kept } = useKeptScroll(`lane ${lane.id}`);
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 150,
    overscan: 5,
    enabled: items.length >= 50,
    initialOffset: () => kept().top,
    initialMeasurementsCache: kept().rows,
  });
  const visible = virtual.getVirtualItems();
  const last = visible.at(-1)?.index ?? 0;
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Load the next server page when the virtual viewport approaches the end of the board column.
  useEffect(() => {
    if (!folded && history.hasNextPage && !history.isFetchingNextPage && last >= items.length - 5)
      void history.fetchNextPage();
  }, [
    folded,
    history.hasNextPage,
    history.isFetchingNextPage,
    history.fetchNextPage,
    last,
    items.length,
  ]);
  const [listRef, edges] = useScrollEdges();
  // oxlint-disable-next-line usine/no-manual-memo -- useVirtualizer() makes the compiler skip this component (IncompatibleLibrary), and a new ref on each render would scroll the lane.
  const attach = useCallback(
    (node: HTMLDivElement) => {
      scroll.current = node;
      const stop = keep(node, () => virtual.takeSnapshot());
      listRef(node);
      return () => {
        stop?.();
        listRef(null);
        scroll.current = null;
      };
    },
    [keep, listRef, virtual],
  );
  usePageCommands(
    foldable ? [{ label: laneFoldCommand(lane.name, folded), run: () => setFolded(!folded) }] : [],
  );
  if (folded) return <LaneRail lane={lane} open={() => setFolded(false)} />;
  return (
    <section
      ref={setNodeRef}
      aria-label={`${lane.name} lane`}
      className={cn(
        "flex w-68 shrink-0 flex-col gap-2 rounded-lg transition",
        targeted && "bg-muted/40 ring-6 ring-muted/40",
      )}
    >
      <header
        className={cn(
          "z-20 -mx-0.5 flex shrink-0 flex-col gap-1.5 px-1 pt-1 pb-1",
          !targeted && "bg-background",
        )}
      >
        <div className="flex h-6 items-center">
          <h2 className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-semibold">{lane.name}</span>
            <span className="text-sm text-muted-foreground tabular-nums">{count}</span>
          </h2>
          {flow !== undefined && <FlowArrow flow={flow} />}
          {foldable && (
            <TextTooltip text={`Fold ${lane.name}`} repeats>
              <Button
                tone="muted"
                variant="ghost"
                size="icon-xs"
                aria-expanded={true}
                aria-label={`Fold ${lane.name}`}
                className="ml-auto"
                onClick={() => setFolded(true)}
              >
                <ArrowsInLineHorizontalIcon aria-hidden="true" />
              </Button>
            </TextTooltip>
          )}
        </div>
        <div className="min-h-5">
          {lane.sources.length > 0 && <LaneSources sources={lane.sources} catalog={catalog} />}
        </div>
      </header>
      {/* Scrolls on its own, so each lane scrolls independently; the faded edges show that more cards
          are above or below. The negative margin keeps card rings and shadows inside the clip. */}
      <div
        ref={attach}
        aria-label={`${lane.name} cards`}
        tabIndex={edges.above || edges.below ? 0 : undefined}
        className={cn(
          "-mx-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-y-contain px-1 pb-1 outline-none [--edge-fade:calc(100%-2.5rem)] focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
          edges.above && "mask-t-from-(--edge-fade)",
          edges.below && "mask-b-from-(--edge-fade)",
        )}
      >
        <SortableContext
          items={items.map(({ itemKey }) => itemKey)}
          strategy={verticalListSortingStrategy}
        >
          {count === 0 && (
            <p className="rounded-lg border border-dashed border-input px-3 py-2.5 text-xs text-muted-foreground">
              No tasks
            </p>
          )}
          <div
            style={
              items.length >= 50 ? { "--list-height": `${virtual.getTotalSize()}px` } : undefined
            }
            className={cn(
              "flex shrink-0 flex-col gap-2",
              items.length >= 50 && "relative h-(--list-height)",
            )}
          >
            {(items.length >= 50
              ? visible
              : items.map((_, index) => ({ index, key: index, start: 0 }))
            ).map((row) => {
              const item = items[row.index];
              if (item === undefined) return null;
              const phase = moves.find(({ itemKey }) => itemKey === item.itemKey)?.phase;
              const moveDisabled =
                readOnly || !item.can.move.allowed || pending || phase !== undefined;
              return (
                <div
                  key={item.itemKey}
                  data-index={row.index}
                  ref={items.length >= 50 ? virtual.measureElement : undefined}
                  style={items.length >= 50 ? { "--row-start": `${row.start}px` } : undefined}
                  className={
                    items.length >= 50
                      ? "absolute top-0 left-0 w-full translate-y-(--row-start) pb-2"
                      : undefined
                  }
                >
                  <BoardCard
                    item={item}
                    project={project}
                    showRepository={showRepository}
                    lane={lane}
                    catalog={catalog}
                    draggable={!moveDisabled && targets.length > 0}
                    phase={phase}
                    moves={{ targets, disabled: moveDisabled, onMove }}
                    stall={stallOf(item)}
                    readOnly={readOnly}
                    openRun={openRun}
                  />
                </div>
              );
            })}
          </div>
          {history.isFetchingNextPage && (
            <p role="status" className="text-xs text-muted-foreground">
              {loadingTasks}
            </p>
          )}
          {history.isError && (
            <Button
              type="button"
              variant="destructive-link"
              size="inline"
              onClick={() => void history.refetch()}
            >
              {retryTasks}
            </Button>
          )}
        </SortableContext>
      </div>
    </section>
  );
};
