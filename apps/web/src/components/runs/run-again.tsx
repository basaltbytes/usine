import type { RunView } from "@usine/api/run";
import { Option } from "effect";
import { cn } from "~/lib/utils";
import { dayTimeLabel, timestampLabel } from "~/lib/strings";
import { RunIdLink } from "~/components/runs/run-id-link";
import { TextTooltip } from "~/components/text-tooltip";

type RunAgainLineProps = {
  readonly run: Pick<RunView, "runAgain" | "openedAt" | "repository">;
  /** `link` links the earlier Run's short ID to its Run page; `text` is for use inside another link or button. */
  readonly source: "link" | "text";
  readonly className?: string;
};

/** If the Run was opened by its trigger, renders nothing. */
export const RunAgainLine = ({ run, source, className }: RunAgainLineProps) => {
  if (run.runAgain === null) return null;
  const { from, requestedBy } = run.runAgain;
  return (
    <span className={cn("text-muted-foreground", className)}>
      <span className="whitespace-nowrap">
        {Option.match(requestedBy, {
          onNone: () => "Run again",
          onSome: (login) => `Run again by ${login}`,
        })}
      </span>
      {" · "}
      <TextTooltip text={timestampLabel(run.openedAt)}>
        <time dateTime={run.openedAt} className="font-mono text-xs whitespace-nowrap tabular-nums">
          {dayTimeLabel(run.openedAt)}
        </time>
      </TextTooltip>
      {" · "}
      <span className="whitespace-nowrap">
        from run{" "}
        {source === "link" ? (
          <RunIdLink repository={run.repository} run={from} />
        ) : (
          <span className="font-mono text-xs">{from.slice(0, 8)}</span>
        )}
      </span>
    </span>
  );
};
