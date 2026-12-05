import type { OutOfMemoryKills } from "@usine/core/attempt";
import type { AttemptSalvage } from "@usine/core/attempt/salvage";
import type { FailureView } from "@usine/orchestrator/operator";
import { Match, Option } from "effect";
import { useId } from "react";
import { Markdown } from "~/components/markdown";
import { ResultMessage } from "~/components/runs/result-message";
import { StateMark } from "~/components/status-badge";
import { resultParts } from "~/lib/runs/result";
import { cn } from "~/lib/utils";
import {
  failureMessage,
  failureReason,
  memoryProcessesLabel,
  missingMemoryProcessesLine,
  outOfMemoryLine,
  finalReportLabel,
  outcomeLabel,
  outcomePickedLabel,
} from "~/lib/runs/strings";
import type { AttemptEnd } from "~/lib/runs/transcript/document/model";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

type FailureNoteProps = {
  readonly failure: FailureView;
  readonly className?: string;
};

const FailureNote = ({ failure, className }: FailureNoteProps) => {
  const harnessLabel = useHarnessLabel();
  return (
    <div
      className={cn(
        "rounded-lg border border-destructive/25 bg-destructive/8 px-3 pt-2 pb-2.5 text-sm",
        className,
      )}
    >
      <p className="font-medium text-destructive">{failureReason(failure)}</p>
      <Markdown className="wrap-anywhere">{failureMessage(failure, harnessLabel)}</Markdown>
    </div>
  );
};

type SalvageLineProps = { readonly salvage: AttemptSalvage | null };

export const SalvageLine = ({ salvage }: SalvageLineProps) => (
  <p className="text-xs text-muted-foreground wrap-anywhere">
    {salvage === null
      ? "No salvage branch"
      : Match.valueTags(salvage, {
          Pushed: ({ ref, commit }) => (
            <>
              Unfinished work pushed to <span className="font-mono">{ref}</span> at{" "}
              <span className="font-mono">{commit.slice(0, 7)}</span>
            </>
          ),
          PartlyPushed: ({ ref, commit, path, message }) => (
            <>
              Unfinished work pushed to <span className="font-mono">{ref}</span> at{" "}
              <span className="font-mono">{commit.slice(0, 7)}</span>, except files kept at{" "}
              <span className="font-mono">{path}</span>. {message}
            </>
          ),
          Retained: ({ path, message }) => (
            <>
              Salvage incomplete: unfinished work at <span className="font-mono">{path}</span>,
              retried at each startup while the worker is configured. Last error: {message}
            </>
          ),
          Rejected: ({ path, message }) => (
            <>
              Salvage rejected: unfinished work at <span className="font-mono">{path}</span>. The
              remote refused its push, so startup doesn't retry it until its commit changes. Error:{" "}
              {message}
            </>
          ),
        })}
  </p>
);

type FinalReportProps = { readonly text: string };

const FinalReport = ({ text }: FinalReportProps) => {
  const labelId = useId();
  return (
    <section aria-labelledby={labelId} className="space-y-1">
      <p id={labelId} className="text-xs text-muted-foreground">
        {finalReportLabel}
      </p>
      <Markdown className="text-md wrap-anywhere">{text}</Markdown>
    </section>
  );
};

type OutcomeLineProps = {
  readonly outcome: Option.Option<string>;
  /** Whether the operator picked the outcome after the Attempt failed. */
  readonly picked: boolean;
};

const OutcomeLine = ({ outcome, picked }: OutcomeLineProps) =>
  Option.match(outcome, {
    onNone: () => null,
    onSome: (name) => (
      <p className="text-sm">
        {picked ? outcomePickedLabel : outcomeLabel}{" "}
        <code className="font-mono text-xs">{name}</code>
      </p>
    ),
  });

type EndProps = { readonly end: AttemptEnd };

const End = ({ end }: EndProps) =>
  Match.valueTags(end, {
    Failed: ({ failure, report, outcome, salvage }) => (
      <div className="space-y-2">
        <FailureNote failure={failure} />
        <OutcomeLine outcome={outcome} picked />
        {Option.match(report, {
          onNone: () => null,
          onSome: (text) => <FinalReport text={text} />,
        })}
        <SalvageLine salvage={salvage} />
      </div>
    ),
    Succeeded: ({ message, outcome }) => (
      <div className="space-y-1">
        <p className="flex items-center gap-2 text-sm font-medium">
          <StateMark state="Succeeded" />
          Succeeded
        </p>
        <OutcomeLine outcome={outcome} picked={false} />
        {Option.match(message, {
          onNone: () => null,
          onSome: (text) => <ResultMessage result={resultParts(text)} />,
        })}
      </div>
    ),
    Canceled: ({ salvage }) => (
      <div className="space-y-1">
        <p className="flex items-center gap-2 text-sm font-medium">
          <StateMark state="Canceled" />
          Canceled
        </p>
        <SalvageLine salvage={salvage} />
      </div>
    ),
  });

type OutOfMemoryLineProps = { readonly kills: OutOfMemoryKills };

const OutOfMemoryLine = ({ kills }: OutOfMemoryLineProps) => {
  const processesLabelId = useId();
  return (
    <div className="space-y-1 text-xs text-warning wrap-anywhere">
      <p>
        <span className="sr-only">Warning: </span>
        {outOfMemoryLine(kills)}
      </p>
      {kills.processes.length > 0 && (
        <div>
          <p id={processesLabelId}>{memoryProcessesLabel}</p>
          <ul aria-labelledby={processesLabelId}>
            {kills.processes.map(({ command, pid }, index) => (
              <li key={index}>
                <code>{command}</code> (host PID {pid})
              </li>
            ))}
          </ul>
        </div>
      )}
      {kills.processes.length < kills.kills && (
        <p>{missingMemoryProcessesLine(kills.kills - kills.processes.length)}</p>
      )}
    </div>
  );
};

type OutcomeProps = {
  readonly end: AttemptEnd;
  readonly outOfMemory: OutOfMemoryKills | null;
};

export const Outcome = ({ end, outOfMemory }: OutcomeProps) =>
  outOfMemory === null ? (
    <End end={end} />
  ) : (
    <div className="space-y-2">
      <End end={end} />
      <OutOfMemoryLine kills={outOfMemory} />
    </div>
  );
