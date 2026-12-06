import { ArchiveIcon, WarningIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ProjectId } from "@usine/core/project";
import type { TaskOutputView, TaskView } from "@usine/orchestrator/operator";
import type { Array } from "effect";
import { type ComponentProps, lazy, Suspense, useId, useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { NativeSelect, NativeSelectOption } from "~/components/ui/native-select";
import { Skeleton } from "~/components/ui/skeleton";
import {
  headDistance,
  pullRequestHead,
  runLoop,
  walkthroughPayload,
} from "~/features/tasks/lib/outputs";
import { fileLoader } from "~/features/tasks/lib/file-loader";
import { reviewMarks } from "~/features/tasks/lib/review-marks";
import { stepOutputQuery } from "~/features/tasks/queries";
import {
  loadingWalkthrough,
  retryWalkthrough,
  staleWalkthrough,
  staleWalkthroughDetail,
  walkthroughFailed,
  walkthroughLabel,
  walkthroughOf,
  walkthroughRemoved,
  walkthroughRemovedDetail,
} from "~/features/tasks/strings";

const WalkthroughViewer = lazy(() =>
  import("./viewer").then(({ WalkthroughViewer }) => ({ default: WalkthroughViewer })),
);

const LoadingWalkthrough = () => (
  <div role="status" aria-label={loadingWalkthrough} className="space-y-2 py-2">
    <Skeleton className="h-8 w-full" />
    <Skeleton className="h-24 w-full" />
  </div>
);

const outputKey = ({ attemptId, name }: TaskOutputView) => `${attemptId}/${name}`;

type SavedReviewViewerProps = Omit<
  ComponentProps<typeof WalkthroughViewer>,
  "reviewMarks" | "loadFile"
> & {
  readonly output: TaskOutputView;
  readonly task: TaskView;
  readonly project: ProjectId | undefined;
};

/**
 * Shows the walkthrough of `output` with the reader's saved review marks, and loads the files it
 * references from the task's repository. The viewer reloads the marks, and aborts a pending save
 * or file load, whenever its host changes, so the host changes only with the output.
 */
const SavedReviewViewer = ({ output, task, project, ...viewer }: SavedReviewViewerProps) => (
  <WalkthroughViewer
    {...viewer}
    reviewMarks={reviewMarks(output.runId, output.name)}
    loadFile={project === undefined ? undefined : fileLoader(project, task.repository)}
  />
);

type TaskWalkthroughProps = {
  readonly task: TaskView;
  /** The project of the task's repository; without it, referenced files show their changed lines only. */
  readonly project: ProjectId | undefined;
  /** The task's walkthroughs, newest first. */
  readonly walkthroughs: Array.NonEmptyReadonlyArray<TaskOutputView>;
  readonly section: string | undefined;
  readonly onSectionChange: (section: string) => void;
};

/**
 * Shows the newest walkthrough of the task's pull request, or an older one that the reader picks,
 * and marks one whose commit isn't the pull request's head. The viewer saves the reader's review
 * marks. A removed walkthrough shows its removal time without fetching its content.
 */
export const TaskWalkthrough = ({
  task,
  project,
  walkthroughs,
  section,
  onSectionChange,
}: TaskWalkthroughProps) => {
  const selectId = useId();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const output =
    walkthroughs.find((candidate) => outputKey(candidate) === selected) ?? walkthroughs[0];
  const payload = useQuery({
    ...stepOutputQuery(output.runId, output.name),
    enabled: output.prunedAt === null,
  });
  const head = pullRequestHead(task, output);
  return (
    <div
      ref={(node) =>
        setScrollRoot(node?.closest<HTMLElement>("[data-scroll-root]") ?? document.documentElement)
      }
      className="flex min-w-0 flex-col gap-3 pt-3"
    >
      {walkthroughs.length > 1 && (
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <label htmlFor={selectId}>{walkthroughLabel}</label>
          <NativeSelect
            id={selectId}
            value={outputKey(output)}
            onChange={(event) => setSelected(event.target.value)}
            className="min-w-0 max-w-full"
          >
            {walkthroughs.map((candidate) => (
              <NativeSelectOption key={outputKey(candidate)} value={outputKey(candidate)}>
                {walkthroughOf(candidate.commit, runLoop(task, candidate.runId))}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      {output.stale && output.prunedAt === null && output.commit !== null && head !== undefined && (
        <Alert variant="warning" role="status">
          <WarningIcon weight="fill" className="text-needs-you" />
          <AlertTitle>{staleWalkthrough}</AlertTitle>
          <AlertDescription>{staleWalkthroughDetail(output.commit, head)}</AlertDescription>
        </Alert>
      )}
      {output.prunedAt !== null ? (
        <Alert role="status">
          <ArchiveIcon />
          <AlertTitle>{walkthroughRemoved}</AlertTitle>
          <AlertDescription>{walkthroughRemovedDetail(output.prunedAt)}</AlertDescription>
        </Alert>
      ) : payload.isPending ? (
        <LoadingWalkthrough />
      ) : payload.isError ? (
        <div className="space-y-2">
          <ErrorAlert title={walkthroughFailed} message={payload.error.message} />
          <Button variant="outline" size="sm" onClick={() => void payload.refetch()}>
            {retryWalkthrough}
          </Button>
        </div>
      ) : (
        scrollRoot !== null && (
          <Suspense fallback={<LoadingWalkthrough />}>
            <SavedReviewViewer
              key={outputKey(output)}
              output={output}
              task={task}
              project={project}
              payload={walkthroughPayload(payload.data)}
              headDistance={headDistance(head, walkthroughPayload(payload.data))}
              section={section}
              onSectionChange={onSectionChange}
              scrollRoot={scrollRoot}
            />
          </Suspense>
        )
      )}
    </div>
  );
};
