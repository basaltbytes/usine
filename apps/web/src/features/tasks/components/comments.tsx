import { useQuery } from "@tanstack/react-query";
import type { ItemEntryView, TaskItemView, TaskPageView } from "@usine/api/task";
import { Markdown } from "~/components/markdown";
import { TextTooltip } from "~/components/text-tooltip";
import { Card, CardContent } from "~/components/ui/card";
import { GitHubRest } from "~/features/tasks/components/github-rest";
import { SectionHeading } from "~/features/tasks/components/section";
import {
  bodyTruncated,
  commentsTitle,
  deletedAuthor,
  entriesOnGitHub,
  entryLabel,
} from "~/features/tasks/strings";
import { dayTimeLabel, timestampLabel } from "~/lib/strings";
import { itemQuery } from "~/lib/tasks/queries";

type CommentProps = {
  readonly entry: ItemEntryView;
  /** The item's page on GitHub. */
  readonly url: string;
};

const Comment = ({ entry, url }: CommentProps) => (
  <Card size="sm">
    <CardContent>
      <div className="flex flex-col items-start gap-2">
        <div className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="font-medium wrap-anywhere">{entry.author ?? deletedAuthor}</span>
          <span className="text-xs text-muted-foreground">{entryLabel(entry)}</span>
          {entry.path !== undefined && (
            <span className="font-mono text-xs wrap-anywhere">{entry.path}</span>
          )}
          {entry.at !== null && (
            <TextTooltip text={timestampLabel(entry.at)}>
              <time
                dateTime={entry.at}
                className="ml-auto font-mono text-xs text-muted-foreground tabular-nums"
              >
                {dayTimeLabel(entry.at)}
              </time>
            </TextTooltip>
          )}
        </div>
        {entry.text.trim() !== "" && (
          <Markdown className="w-full text-sm wrap-anywhere">{entry.text}</Markdown>
        )}
        {entry.text.length < entry.length && <GitHubRest href={url}>{bodyTruncated}</GitHubRest>}
      </div>
    </CardContent>
  </Card>
);

type ItemCommentsProps = {
  readonly task: TaskPageView;
  readonly item: TaskItemView;
};

/**
 * The comments, reviews, and review comments of an issue or pull request, in the order of the read
 * that `ItemBody` shares, which also shows its loading and its failure. Those that the read leaves
 * out are counted in a link to GitHub. Renders nothing for an item without any.
 */
export const ItemComments = ({ task, item }: ItemCommentsProps) => {
  const { data } = useQuery(itemQuery(task.repository, item.number));
  if (data === undefined) return null;
  const comments = data.entries.filter(({ kind }) => kind !== "body");
  const missing = data.omitted + data.entriesTotal - data.entries.length;
  if (comments.length === 0 && missing === 0) return null;
  return (
    <section aria-labelledby="item-comments" className="flex max-w-[100ch] flex-col gap-3">
      <SectionHeading id="item-comments" title={commentsTitle} count={comments.length + missing} />
      <ol className="flex flex-col gap-3">
        {comments.map((entry) => (
          <li key={entry.entry}>
            <Comment entry={entry} url={item.url} />
          </li>
        ))}
      </ol>
      {missing > 0 && <GitHubRest href={item.url}>{entriesOnGitHub(missing)}</GitHubRest>}
    </section>
  );
};
