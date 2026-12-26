import { CiHandoffLine, CiWaitLine } from "~/components/runs/ci";
import type { MachineView } from "@usine/api/workers";
import type { RunDetailView } from "@usine/api/run";
import { Option } from "effect";
import { useNow } from "~/hooks/use-now";
import { clockLabel, timestampLabel } from "~/lib/strings";
import { machineCreationLine } from "~/lib/workers/strings";
import {
  upgradeWaitLine,
  machineWaitLine,
  messageDeliveryLabel,
  queuedMessageLabel,
  reconnectingLine,
  runStateName,
} from "~/lib/runs/strings";
import { CurrentActivity } from "~/components/runs/transcript/activity";
import { readerDocument, type AttemptEnd } from "~/lib/runs/transcript/document/model";
import { previewText } from "~/lib/runs/transcript/document/text";
import { useHarnessLabel } from "~/lib/configuration/capabilities";
import { projectTranscript } from "~/lib/runs/transcript/model";
import { Outcome } from "~/components/runs/transcript/outcome";
import { TextTooltip } from "~/components/text-tooltip";

type LiveSummaryProps = { readonly detail: RunDetailView };

const LiveSummary = ({ detail }: LiveSummaryProps) => {
  const harnessLabel = useHarnessLabel();
  const document = readerDocument(
    projectTranscript(
      detail.transcript,
      detail.run.attempts,
      detail.sessionState,
      new Set(detail.earlierTranscript.map(({ attemptId }) => attemptId)),
      harnessLabel,
    ),
    detail.run.attempts,
    detail.transcript,
  );
  const chapter = [...document.chapters].reverse().find(({ live }) => live);
  const message = document.chapters
    .flatMap(({ rows }) => rows)
    .reverse()
    .find((row) => row._tag === "Message");
  return (
    <div className="space-y-4">
      {chapter === undefined ? (
        <p className="text-muted-foreground">Attempt starting</p>
      ) : (
        <CurrentActivity chapter={chapter} />
      )}
      {message?._tag === "Message" && (
        <section aria-label="Latest message" className="space-y-1">
          <p className="flex items-baseline gap-2 text-xs">
            <span className="font-medium">{message.speaker.name}</span>
            <TextTooltip text={timestampLabel(message.receivedAt)}>
              <time
                dateTime={message.receivedAt}
                className="font-mono tabular-nums text-muted-foreground"
              >
                {clockLabel(message.receivedAt)}
              </time>
            </TextTooltip>
          </p>
          <p className="line-clamp-6 text-md wrap-anywhere">{previewText(message.text)}</p>
          {message.delivery !== null && (
            <p className="text-xs text-muted-foreground">
              {messageDeliveryLabel(message.delivery)}
            </p>
          )}
          {message.queued !== null && (
            <p className="text-xs text-muted-foreground">{queuedMessageLabel(message.queued)}</p>
          )}
        </section>
      )}
    </div>
  );
};

const finalEnd = (run: RunDetailView["run"]): Option.Option<AttemptEnd> => {
  const attempt = run.attempts.at(-1);
  const salvage = attempt?.salvage ?? null;
  const ended = attempt?.outcome;
  // A Run that the operator closed with an outcome keeps its last Attempt's failure.
  const outcome = Option.fromNullishOr(
    ended?._tag === "Succeeded" || ended?._tag === "Failed" ? ended.outcome : null,
  );
  if (run.state._tag === "Succeeded")
    return Option.some({
      _tag: "Succeeded",
      message: Option.fromNullishOr(run.resultMessage),
      outcome,
    });
  if (run.state._tag === "Canceled") return Option.some({ _tag: "Canceled", salvage });
  if (run.state._tag === "Failed" && attempt?.outcome?._tag === "Failed")
    return Option.some({
      _tag: "Failed",
      failure: attempt.outcome.failure,
      report: Option.fromNullishOr(attempt.outcome.report),
      outcome,
      salvage,
    });
  return Option.none();
};

type MachineCreationProps = { readonly machine: MachineView };

const MachineCreation = ({ machine }: MachineCreationProps) => {
  const now = useNow(15_000);
  return <p className="text-muted-foreground">{machineCreationLine(machine, now)}</p>;
};

type RunSummaryProps = { readonly detail: RunDetailView };

export const RunSummary = ({ detail }: RunSummaryProps) => {
  const run = detail.run;
  if (run.upgradeWait !== null)
    return <p className="text-muted-foreground">{upgradeWaitLine(run.upgradeWait)}</p>;
  if (run.machineWait !== null)
    return <p className="text-muted-foreground">{machineWaitLine(run.machineWait)}</p>;
  if (run.reconnecting !== null)
    return (
      <p className="wrap-anywhere text-muted-foreground">{reconnectingLine(run.reconnecting)}</p>
    );
  switch (run.state._tag) {
    case "Pending":
      return <p className="text-muted-foreground">Opened, not scheduled yet</p>;
    case "Waiting":
      return <p className="text-muted-foreground">Waiting for approval</p>;
    case "Queued":
      return detail.machine?.state === "creating" || detail.machine?.state === "preparing" ? (
        <MachineCreation machine={detail.machine} />
      ) : (
        <p className="text-muted-foreground">Approved, waiting for a free worker</p>
      );
    case "AwaitingCi":
      return <CiWaitLine run={run} />;
    case "HandedOff":
      return <CiHandoffLine run={run} />;
    case "Running":
      return <LiveSummary detail={detail} />;
    case "Succeeded":
    case "Failed":
    case "Canceled":
      return Option.match(finalEnd(run), {
        onNone: () => <p className="text-muted-foreground">No attempt started</p>,
        onSome: (end) => (
          <Outcome end={end} outOfMemory={run.attempts.at(-1)?.outOfMemory ?? null} />
        ),
      });
    case "Unknown":
      return <p className="text-muted-foreground">{runStateName(run.state)}</p>;
  }
};
