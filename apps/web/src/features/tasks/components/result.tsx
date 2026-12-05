import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { TaskItemView, TaskView } from "@usine/orchestrator/operator";
import { useState } from "react";
import { ItemMark } from "~/components/item/mark";
import { Markdown } from "~/components/markdown";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { SectionEmpty } from "~/features/tasks/components/section";
import {
  bodyTruncated,
  checksState,
  itemFailed,
  noDescription,
  noPullRequest,
  noPullRequestHint,
  reviewState,
  showAll,
  showLess,
} from "~/features/tasks/strings";
import { itemQuery } from "~/lib/tasks/queries";
import { cn } from "~/lib/utils";

/** Longer descriptions fold to their beginning until Show all. */
const FOLD_AT = 1200;

type ItemBodyProps = {
  readonly task: TaskView;
  readonly item: TaskItemView;
  /** Whether a long description folds to its beginning. */
  readonly folds: boolean;
};

/** The description of an issue or pull request as polling last stored it. */
export const ItemBody = ({ task, item, folds }: ItemBodyProps) => {
  const read = useQuery(itemQuery(task.repository, item.number));
  const [open, setOpen] = useState(false);
  if (read.isPending)
    return (
      <div className="max-w-[100ch] space-y-2">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-5 w-full" />
        <Skeleton className="h-5 w-5/6" />
      </div>
    );
  if (read.isError)
    return (
      <p className="text-sm text-destructive">
        {itemFailed}: {read.error.message}
      </p>
    );
  const body = read.data.entries.find(({ kind }) => kind === "body");
  if (body === undefined || body.text.trim() === "")
    return <p className="text-sm text-muted-foreground">{noDescription}</p>;
  const long = folds && body.text.length > FOLD_AT;
  return (
    <div className="max-w-[100ch] space-y-2">
      <Markdown
        className={cn(
          "text-sm wrap-anywhere",
          long &&
            !open &&
            "max-h-72 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]",
        )}
      >
        {body.text}
      </Markdown>
      {(long || body.text.length < body.length) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {long && (
            <Button
              variant="disclosure"
              size="detail"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="-ml-2"
            >
              {open ? showLess : showAll}
            </Button>
          )}
          {body.text.length < body.length && (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-4"
            >
              {bodyTruncated}
              <ArrowSquareOutIcon aria-hidden="true" className="size-3" />
            </a>
          )}
        </div>
      )}
    </div>
  );
};

type TaskResultProps = { readonly task: TaskView };

/**
 * The Task's result: its newest pull request with its state, checks and review decision, then its
 * description.
 */
export const TaskResult = ({ task }: TaskResultProps) => {
  const pullRequest = task.items.filter(({ kind }) => kind === "pr").at(-1);
  if (pullRequest === undefined)
    return <SectionEmpty title={noPullRequest}>{noPullRequestHint}</SectionEmpty>;
  return (
    <section aria-labelledby="task-result" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-muted-foreground">
        {/* A Task that began as this pull request already shows it as the page's heading. */}
        <h2
          id="task-result"
          className={cn(
            "flex min-w-0 items-baseline gap-2 text-foreground",
            pullRequest.number === task.number && "sr-only",
          )}
        >
          <ItemMark item={pullRequest} />
          <span className="font-medium wrap-anywhere">{pullRequest.title}</span>
        </h2>
        {pullRequest.pullRequest !== null && pullRequest.state === "pr-open" && (
          <>
            <a
              className="underline-offset-4 hover:underline"
              href={`${pullRequest.url}/checks`}
              target="_blank"
              rel="noreferrer"
            >
              {checksState(pullRequest.pullRequest.checks)}
            </a>
            <span>{reviewState(pullRequest.pullRequest.review)}</span>
          </>
        )}
        {pullRequest.conflicting && <span className="text-destructive">Conflicts with base</span>}
      </div>
      <ItemBody task={task} item={pullRequest} folds />
    </section>
  );
};
