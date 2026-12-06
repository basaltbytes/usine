import { ArchiveIcon, WarningIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ProjectId } from "@usine/core/project";
import type { RepositoryName } from "@usine/core/repository";
import type { TaskOutputView, TaskView } from "@usine/orchestrator/operator";
import { type ComponentProps, lazy, Suspense, useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { NativeSelect, NativeSelectOption } from "~/components/ui/native-select";
import { Skeleton } from "~/components/ui/skeleton";
import {
  diffSize,
  headDistance,
  pullRequestHead,
  pullRequestState,
  runLoop,
  walkthroughPayload,
  withPullRequestState,
} from "~/features/tasks/lib/outputs";
import { fileLoader } from "~/features/tasks/lib/file-loader";
import { reviewMarks } from "~/features/tasks/lib/review-marks";
import { stepOutputQuery } from "~/features/tasks/queries";
import {
  diffSizeLabel,
  filesChanged,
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

type SavedReviewViewerProps = Omit<
  ComponentProps<typeof WalkthroughViewer>,
  "reviewMarks" | "loadFile"
> & {
  readonly output: TaskOutputView;
  readonly repository: RepositoryName;
  readonly project: ProjectId | undefined;
};

/**
 * Shows the walkthrough of `output` with the reader's saved review marks, and loads the files it
 * references from `repository`. The viewer reloads the marks, and aborts a pending save or file
 * load, whenever its host changes, so the host changes only with the output. The props are the
 * output and strings, not the task, which a task update in the repository replaces.
 */
const SavedReviewViewer = ({ output, repository, project, ...viewer }: SavedReviewViewerProps) => (
  <WalkthroughViewer
    {...viewer}
    reviewMarks={reviewMarks(output.runId, output.name)}
    loadFile={project === undefined ? undefined : fileLoader(project, repository)}
  />
);

/** Identifies a walkthrough among those of one task. */
export const walkthroughKey = ({ attemptId, name }: TaskOutputView) => `${attemptId}/${name}`;

type WalkthroughPickerProps = {
  readonly task: TaskView;
  /** The task's walkthroughs, newest first. */
  readonly walkthroughs: ReadonlyArray<TaskOutputView>;
  /** The key of the walkthrough on screen. */
  readonly value: string;
  readonly onChange: (key: string) => void;
};

/** Picks one of the task's walkthroughs by its commit and loop, for a task that has several. */
export const WalkthroughPicker = ({
  task,
  walkthroughs,
  value,
  onChange,
}: WalkthroughPickerProps) => (
  <NativeSelect
    size="sm"
    aria-label={walkthroughLabel}
    value={value}
    onChange={(event) => onChange(event.target.value)}
    className="min-w-0 max-w-full"
  >
    {walkthroughs.map((candidate) => (
      <NativeSelectOption key={walkthroughKey(candidate)} value={walkthroughKey(candidate)}>
        {walkthroughOf(candidate.commit, runLoop(task, candidate.runId))}
      </NativeSelectOption>
    ))}
  </NativeSelect>
);

type WalkthroughDiffSizeProps = { readonly output: TaskOutputView };

/**
 * Shows how many files the walkthrough's diff changes and how many lines it adds and deletes.
 * Shows nothing while the walkthrough loads, and for one whose body was removed.
 */
export const WalkthroughDiffSize = ({ output }: WalkthroughDiffSizeProps) => {
  const size = useQuery({
    ...stepOutputQuery(output.runId, output.name),
    enabled: output.prunedAt === null,
    select: (content) => diffSize(walkthroughPayload(content)),
  }).data;
  if (size === undefined) return null;
  return (
    <p
      aria-label={diffSizeLabel(size.files, size.additions, size.deletions)}
      className="flex items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
    >
      <span>{filesChanged(size.files)}</span>
      <span className="text-run-succeeded">+{size.additions}</span>
      <span className="text-destructive">−{size.deletions}</span>
    </p>
  );
};

type TaskWalkthroughProps = {
  readonly task: TaskView;
  /** The project of the task's repository; without it, referenced files show their changed lines only. */
  readonly project: ProjectId | undefined;
  /** The walkthrough to show. */
  readonly output: TaskOutputView;
  readonly section: string | undefined;
  readonly onSectionChange: (section: string) => void;
};

/**
 * Shows one walkthrough of the task's pull request with the pull request's last polled state, and
 * marks one whose commit isn't the pull request's head. The viewer saves the reader's review
 * marks. A removed walkthrough shows its removal time without fetching its content.
 */
export const TaskWalkthrough = ({
  task,
  project,
  output,
  section,
  onSectionChange,
}: TaskWalkthroughProps) => {
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const state = pullRequestState(task, output);
  // The query's structural sharing returns the same object while the content and the state are the
  // same, and the viewer keeps a pending save only while its payload is the same object.
  const payload = useQuery({
    ...stepOutputQuery(output.runId, output.name),
    enabled: output.prunedAt === null,
    select: (content) => withPullRequestState(walkthroughPayload(content), state),
  });
  const head = pullRequestHead(task, output);
  return (
    <div
      ref={(node) =>
        setScrollRoot(node?.closest<HTMLElement>("[data-scroll-root]") ?? document.documentElement)
      }
      className="flex min-w-0 flex-col gap-3 pt-3"
    >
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
              key={walkthroughKey(output)}
              output={output}
              repository={task.repository}
              project={project}
              payload={payload.data}
              headDistance={headDistance(head, payload.data)}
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
