import { ArrowUpRightIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { ProjectId } from "@usine/core/project";
import { RunId } from "@usine/core/run";
import { ItemMark } from "~/components/item/mark";
import { StatusBadge } from "~/components/status-badge";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import type { UncardedRun } from "~/features/projects/lib/board";
import { runStateName } from "~/lib/runs/strings";

type UncardedRunsProps = {
  readonly project: ProjectId;
  readonly runs: ReadonlyArray<UncardedRun>;
  readonly openRun: (runId: RunId) => void;
};

export const UncardedRuns = ({ project, runs, openRun }: UncardedRunsProps) => (
  // Sticks to the left edge of the Board's scroll area and is no wider than the scroll container.
  <Card className="sticky left-4 w-[min(64rem,calc(100cqw-2rem))] md:left-5 md:w-[min(64rem,calc(100cqw-2.5rem))]">
    <CardHeader>
      <CardTitle>Runs without a card</CardTitle>
      <CardDescription>
        {runs.length} run{runs.length === 1 ? "" : "s"} with no card on this board
      </CardDescription>
    </CardHeader>
    <CardContent>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Loop</TableHead>
            <TableHead>Agent</TableHead>
            <TableHead>Item</TableHead>
            <TableHead>State</TableHead>
            <TableHead className="w-0" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map(({ run, item, issues }) => (
            <TableRow key={run.id} className="cursor-pointer" onClick={() => openRun(run.id)}>
              <TableCell variant="label">{run.loop}</TableCell>
              <TableCell>{run.agent}</TableCell>
              <TableCell className="max-w-96">
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  {item === null ? (
                    <span className="text-muted-foreground">None</span>
                  ) : (
                    <span className="max-w-full truncate">{item.label}</span>
                  )}
                  {issues.map((issue) => (
                    <Link
                      key={issue.itemKey}
                      to="/projects/$project/tasks/$number"
                      params={{ project, number: String(issue.number) }}
                      search={{ repository: run.repository }}
                      className="shrink-0 rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <ItemMark item={issue} linked={false} />
                    </Link>
                  ))}
                </span>
              </TableCell>
              <TableCell>
                <StatusBadge state={run.state._tag} label={runStateName(run.state)} />
              </TableCell>
              <TableCell className="text-right">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Open run ${run.id}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    openRun(run.id);
                  }}
                >
                  <ArrowUpRightIcon aria-hidden="true" />
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </CardContent>
  </Card>
);
