import { Markdown } from "~/components/markdown";
import type { ResultParts } from "~/lib/runs/result";
import { ciPassedLine, labelAdded, labelRemoved, noResultMessage } from "~/lib/runs/strings";
import { cn } from "~/lib/utils";

type ResultMessageProps = {
  /** A succeeded Run's result message, from `resultParts`. */
  readonly result: ResultParts;
  readonly className?: string;
};

/**
 * A succeeded Run's result: its message without the markers usine reads and, for a Run that waited
 * for CI, the commit it pushed and the label changes usine made when CI passed.
 */
export const ResultMessage = ({ result, className }: ResultMessageProps) => {
  const { text, ciWait } = result;
  if (text === "" && ciWait === null)
    return <p className="text-muted-foreground">{noResultMessage}</p>;
  return (
    <div className={cn("space-y-3", className)}>
      {text !== "" && <Markdown className="text-md wrap-anywhere">{text}</Markdown>}
      {ciWait !== null && (
        <div className="space-y-1 text-sm">
          <p>{ciPassedLine(ciWait.head, ciWait.pullRequest)}</p>
          {ciWait.onGreen.some(({ add, remove }) => add.length + remove.length > 0) && (
            <ul className="text-muted-foreground">
              {ciWait.onGreen.flatMap(({ item, add, remove }) => [
                ...add.map((label) => <li key={`+${item}:${label}`}>{labelAdded(label, item)}</li>),
                ...remove.map((label) => (
                  <li key={`-${item}:${label}`}>{labelRemoved(label, item)}</li>
                )),
              ])}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
