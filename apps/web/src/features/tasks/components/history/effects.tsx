import { ArrowSquareOutIcon, ChatCircleIcon, GitCommitIcon } from "@phosphor-icons/react";
import type { RepositoryName } from "@usine/core/repository";
import type { TaskAttemptChangesView, TaskCommentView } from "@usine/orchestrator/operator";
import { commentKindLabel } from "~/lib/tasks/model";
import { commitsPushed } from "~/features/tasks/strings";
import { ItemMark, type ItemRef } from "~/components/item/mark";
import { TextTooltip } from "~/components/text-tooltip";

const link =
  "inline-flex items-center gap-1 rounded-sm text-xs text-foreground underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring/70 focus-visible:outline-solid";

type RunEffectsProps = {
  readonly repository: RepositoryName;
  /** The Run's Attempts that pushed commits to a pull request. */
  readonly pushes: ReadonlyArray<TaskAttemptChangesView>;
  /** The comments and reviews the Run posted. */
  readonly comments: ReadonlyArray<TaskCommentView>;
  /** The pull request the Run opened, if it isn't the Run's own Item. */
  readonly opened: ItemRef | null;
};

/** Links to what the Run did on GitHub: the commits it pushed, and its reviews and comments. */
export const RunEffects = ({ repository, pushes, comments, opened }: RunEffectsProps) => {
  if (pushes.length === 0 && comments.length === 0 && opened === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      {opened !== null && <ItemMark item={opened} />}
      {pushes.map(({ attemptId, base, head }) => (
        <TextTooltip key={attemptId} text={commitsPushed}>
          <a
            href={`https://github.com/${repository}/compare/${base}...${head}`}
            target="_blank"
            rel="noreferrer"
            className={link}
          >
            <GitCommitIcon aria-hidden="true" className="size-3.5 text-faint" />
            <span className="font-mono">{head.slice(0, 7)}</span>
          </a>
        </TextTooltip>
      ))}
      {comments.map(({ url, kind }) => (
        <a key={url} href={url} target="_blank" rel="noreferrer" className={link}>
          <ChatCircleIcon aria-hidden="true" className="size-3.5 text-faint" />
          {commentKindLabel(kind)}
          <ArrowSquareOutIcon aria-label="Opens on GitHub" className="size-3 text-faint" />
        </a>
      ))}
    </div>
  );
};
