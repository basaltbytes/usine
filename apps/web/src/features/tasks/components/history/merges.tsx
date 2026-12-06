import { GitCommitIcon, GitMergeIcon } from "@phosphor-icons/react";
import type { TaskView } from "@usine/orchestrator/operator";
import { ItemMark } from "~/components/item/mark";
import { TextTooltip } from "~/components/text-tooltip";
import { mergedBy, mergedHead, mergedTitle, mergedWith } from "~/features/tasks/strings";
import { dayTimeLabel, timestampLabel } from "~/lib/strings";

const link =
  "inline-flex items-center gap-1 rounded-sm text-foreground underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring/70 focus-visible:outline-solid";

type TaskMergesProps = { readonly task: TaskView };

/** The task's pull requests that members merged through usine, newest first, on the History rail. */
export const TaskMerges = ({ task }: TaskMergesProps) => {
  if (task.merges.length === 0) return null;
  return (
    <ol className="mb-4 ml-1 border-l border-border">
      {[...task.merges].reverse().map((merge) => {
        const item = task.items.find(
          ({ kind, number }) => kind === "pr" && number === merge.pullRequest,
        ) ?? {
          kind: "pr" as const,
          number: merge.pullRequest,
          url: `https://github.com/${task.repository}/pull/${merge.pullRequest}`,
          state: "pr-merged" as const,
        };
        return (
          <li key={merge.commit} className="relative pb-6 pl-6 last:pb-0">
            {/* A 12px box centred on the rail and on the row's 28px line, as a Run's verdict. */}
            <span className="absolute top-2 left-[-6.5px] flex size-3 items-center justify-center bg-background">
              <GitMergeIcon aria-hidden="true" weight="bold" className="size-3 text-primary" />
            </span>
            <div className="flex min-h-7 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm leading-5">
              <span className="font-medium text-foreground">{mergedTitle}</span>
              <ItemMark item={item} />
              <span className="text-muted-foreground">{mergedWith(merge.method)}</span>
              <TextTooltip text={mergedHead}>
                <a
                  href={`https://github.com/${task.repository}/commit/${merge.head}`}
                  target="_blank"
                  rel="noreferrer"
                  className={link}
                >
                  <GitCommitIcon aria-hidden="true" className="size-3.5 text-faint" />
                  <span className="font-mono text-xs">{merge.head.slice(0, 7)}</span>
                </a>
              </TextTooltip>
              <span className="text-muted-foreground">{mergedBy(merge.mergedBy)}</span>
              <span className="ml-auto text-muted-foreground">
                <TextTooltip text={`${mergedTitle} ${timestampLabel(merge.mergedAt)}`}>
                  <time
                    dateTime={merge.mergedAt}
                    className="font-mono text-xs whitespace-nowrap tabular-nums"
                  >
                    {dayTimeLabel(merge.mergedAt)}
                  </time>
                </TextTooltip>
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
};
