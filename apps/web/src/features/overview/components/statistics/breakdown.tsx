import { TextTooltip } from "~/components/text-tooltip";
import type { Harness } from "@usine/core/agent/brain";
import type {
  DurationSummaryView,
  OutcomeCountsView,
  RunStatisticsView,
  UsageSummaryView,
} from "@usine/api/statistics";
import { type ReactNode, useState } from "react";
import { BrainLine } from "~/components/brain-line";
import { FillCell } from "~/components/fill-cell";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { StatisticsBlock } from "~/features/overview/components/statistics/charts";
import { outcomeTotal, percentLabel } from "~/features/overview/strings";
import { useHarnessLabel } from "~/lib/configuration/capabilities";
import { brainLine, tokensLabel, usdLabel, spanLabel, windowPhrase } from "~/lib/strings";

type Dimension = "loop" | "agent" | "model";

const dimensions: ReadonlyArray<{ readonly value: Dimension; readonly label: string }> = [
  { value: "loop", label: "Loop" },
  { value: "agent", label: "Agent" },
  { value: "model", label: "Model" },
];

interface BreakdownRow {
  /** The row's name as text, which keys the row and titles its cell. */
  readonly name: string;
  /** The cell's content, when it differs from `name`. */
  readonly shown?: ReactNode;
  readonly outcomes: OutcomeCountsView;
  readonly time: DurationSummaryView | null;
  readonly usage: UsageSummaryView;
}

const rowsOf = (
  statistics: RunStatisticsView,
  dimension: Dimension,
  harnessLabel: (id: Harness) => string,
): ReadonlyArray<BreakdownRow> => {
  switch (dimension) {
    case "loop":
      return statistics.loops.map(({ loop, ...group }) => ({ name: loop, ...group }));
    case "agent":
      return statistics.agents.map(({ agent, ...group }) => ({ name: agent, ...group }));
    case "model":
      return statistics.brains.map(({ brain, ...group }) => ({
        name: brainLine(brain, harnessLabel),
        shown: <BrainLine brain={brain} />,
        ...group,
      }));
  }
};

const isDimension = (value: string | undefined): value is Dimension =>
  dimensions.some((dimension) => dimension.value === value);

type BreakdownProps = { readonly statistics: RunStatisticsView };

/** Closed runs per loop or agent, or ended attempts per model, with time, tokens, and cost. */
export const Breakdown = ({ statistics }: BreakdownProps) => {
  const [dimension, setDimension] = useState<Dimension>("loop");
  const harnessLabel = useHarnessLabel();
  const rows = rowsOf(statistics, dimension, harnessLabel);
  const unit = dimension === "model" ? "attempt" : "run";
  return (
    <StatisticsBlock
      title={dimension === "model" ? "Attempts per model" : `Runs per ${dimension}`}
      actions={
        <ToggleGroup
          aria-label="Group by"
          variant="outline"
          size="sm"
          spacing={0}
          value={[dimension]}
          onValueChange={([value]) => {
            if (isDimension(value)) setDimension(value);
          }}
        >
          {dimensions.map(({ value, label }) => (
            <ToggleGroupItem key={value} value={value}>
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      }
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No closed runs {windowPhrase(statistics.window)}
        </p>
      ) : (
        <div className="-mx-2">
          <Table>
            <TableHeader>
              <TableRow variant="static">
                <TableHead>{dimensions.find(({ value }) => value === dimension)?.label}</TableHead>
                <TableHead className="text-right">{unit === "run" ? "Runs" : "Attempts"}</TableHead>
                <TableHead className="text-right">Succeeded</TableHead>
                <TableHead className="text-right max-sm:hidden">Median time</TableHead>
                <TableHead className="text-right max-md:hidden">Tokens per {unit}</TableHead>
                <TableHead className="text-right max-sm:hidden">Cost per {unit}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ name, shown, outcomes, time, usage }) => (
                <TableRow variant="static" key={name}>
                  <TextTooltip text={name} repeats>
                    <FillCell variant={dimension === "model" ? "mono" : undefined} truncate>
                      {shown ?? name}
                    </FillCell>
                  </TextTooltip>
                  <TableCell variant="count" className="text-right">
                    {outcomeTotal(outcomes).toLocaleString("en")}
                  </TableCell>
                  <TableCell variant="count" className="text-right">
                    {percentLabel(outcomes.succeeded, outcomeTotal(outcomes))}
                  </TableCell>
                  <TableCell variant="count" className="text-right max-sm:hidden">
                    {time === null ? "None" : spanLabel(time.medianMillis)}
                  </TableCell>
                  <TableCell variant="count" className="text-right max-md:hidden">
                    {usage.meanTokens === null ? "None" : tokensLabel(usage.meanTokens)}
                  </TableCell>
                  <TextTooltip
                    text={
                      usage.cost === null
                        ? `No ${unit} has a price for every session`
                        : `${usage.cost.priced} of ${usage.measured} priced${usage.cost.estimate ? ", estimate" : ""}`
                    }
                  >
                    <TableCell variant="count" className="text-right max-sm:hidden">
                      {usage.cost === null ? (
                        <span className="text-muted-foreground">No price</span>
                      ) : (
                        usdLabel(usage.cost.meanUsd)
                      )}
                    </TableCell>
                  </TextTooltip>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </StatisticsBlock>
  );
};
