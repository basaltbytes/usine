import type { RunId } from "@usine/core/run";
import type { TaskOutputView, TaskView } from "@usine/orchestrator/operator";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { otherOutputsOf, runLoop } from "~/features/tasks/lib/outputs";
import { SectionHeading } from "~/features/tasks/components/section";
import {
  downloadOutput,
  downloadOutputLabel,
  openRunLabel,
  outputRemoved,
  outputSize,
  outputsTitle,
} from "~/features/tasks/strings";

/** Renders the content of an output of one type. */
type OutputRenderer = (output: TaskOutputView) => ReactNode;

/**
 * The renderers of the output types that the task page knows, by type. A walkthrough has its own
 * tab; an output of a type without a renderer gets a JSON download.
 */
const outputRenderers: ReadonlyMap<string, OutputRenderer> = new Map();

/** The operator API path that reads the output's content. */
const outputPath = ({ runId, name }: TaskOutputView) =>
  `/api/runs/${encodeURIComponent(runId)}/outputs/${name}`;

const jsonDownload: OutputRenderer = (output) => (
  <a
    className="text-primary underline-offset-4 hover:underline"
    href={outputPath(output)}
    download={`${output.name}.json`}
    aria-label={downloadOutputLabel(output.name)}
  >
    {downloadOutput}
  </a>
);

type TaskOutputsProps = {
  readonly task: TaskView;
  readonly openRun: (runId: RunId) => void;
};

/**
 * Lists the task's outputs other than walkthroughs, newest first, with the run that wrote each,
 * and when output retention removed an output's content.
 */
export const TaskOutputs = ({ task, openRun }: TaskOutputsProps) => {
  const outputs = otherOutputsOf(task);
  if (outputs.length === 0) return null;
  return (
    <section aria-labelledby="task-outputs" className="flex flex-col gap-2">
      <SectionHeading id="task-outputs" title={outputsTitle} count={outputs.length} />
      <ul className="flex flex-col divide-y border-t">
        {outputs.map((output) => (
          <li
            key={`${output.attemptId}/${output.name}`}
            className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 py-2"
          >
            <span className="font-mono wrap-anywhere">{output.name}</span>
            <span className="text-muted-foreground wrap-anywhere">{output.type}</span>
            {output.commit !== null && (
              <span className="font-mono text-xs text-muted-foreground">
                {output.commit.slice(0, 7)}
              </span>
            )}
            <span className="text-xs text-muted-foreground tabular-nums">
              {outputSize(output.size)}
            </span>
            <Button variant="link" size="inline" onClick={() => openRun(output.runId)}>
              {openRunLabel(runLoop(task, output.runId))}
            </Button>
            {output.prunedAt === null ? (
              (outputRenderers.get(output.type) ?? jsonDownload)(output)
            ) : (
              <span className="text-xs text-muted-foreground">
                {outputRemoved(output.prunedAt)}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};
