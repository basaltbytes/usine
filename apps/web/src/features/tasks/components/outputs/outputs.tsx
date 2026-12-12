import { api, rejectionMessage } from "~/lib/api";
import { useMutation } from "@tanstack/react-query";
import { ErrorAlert } from "~/components/error-alert";
import type { RunId } from "@usine/core/run";
import type { TaskOutputView, TaskPageView } from "@usine/api/task";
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

const download = async ({ runId, name }: TaskOutputView) => {
  const json = await api((client) => client.runOutput({ params: { runId, name } }));
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(json)], { type: "application/json" }));
  link.download = `${name}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
};
const JsonDownload = ({ output }: { readonly output: TaskOutputView }) => {
  const mutation = useMutation({ mutationFn: download });
  return (
    <>
      <Button
        variant="link"
        size="inline"
        disabled={mutation.isPending}
        aria-label={downloadOutputLabel(output.name)}
        onClick={() => mutation.mutate(output)}
      >
        {downloadOutput}
      </Button>
      {mutation.isError && <ErrorAlert message={rejectionMessage(mutation.error)} />}
    </>
  );
};
const jsonDownload: OutputRenderer = (output) => <JsonDownload output={output} />;

type TaskOutputsProps = {
  readonly task: TaskPageView;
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
