import { PauseIcon } from "@phosphor-icons/react";
import { Match, Option } from "effect";
import { UsineMark } from "~/components/usine-mark";
import { useNow } from "~/hooks/use-now";
import { cn } from "~/lib/utils";
import { clockLabel, timestampLabel } from "~/lib/strings";
import type { ConnectivityWarning } from "~/lib/runs/transcript/document/connectivity";
import type { Chapter } from "~/lib/runs/transcript/document/model";
import { callActivityLabel, currentCall } from "~/lib/runs/transcript/grouping/summary";
import {
  retriesLabel,
  sessionActivityLabel,
  type TranscriptSession,
  type TranscriptTool,
} from "~/lib/runs/transcript/model";
import { sessionWaits } from "~/lib/runs/session-control";
import { presentTool } from "~/lib/runs/transcript/tool/presentation";
import { TextTooltip } from "~/components/text-tooltip";

/** Returns the elapsed time since `startedAt` as `45s`, `3m 12s`, or `2h 5m`. */
export const elapsedActivity = (startedAt: string, now: number): string => {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

type ElapsedProps = {
  readonly since: string;
  readonly className?: string;
};

/** Renders the elapsed time since `since`, updated every second. */
export const Elapsed = ({ since, className }: ElapsedProps) => {
  const now = useNow(1_000);
  return (
    <TextTooltip text={`Since ${timestampLabel(since)}`}>
      <time dateTime={since} aria-live="off" className={cn("font-mono tabular-nums", className)}>
        {elapsedActivity(since, now)}
      </time>
    </TextTooltip>
  );
};

interface Activity {
  readonly label: string;
  readonly detail: string;
  readonly since: Option.Option<string>;
}

/** Returns the session's activity; a session that is not `Live` never reports a running tool. */
export const describeActivity = (session: TranscriptSession): Activity => {
  if (session.status !== "Live")
    return { label: session.status, detail: "", since: Option.none<string>() };
  const tool = currentCall(
    session.entries.filter((entry): entry is TranscriptTool => entry._tag === "Tool"),
  );
  if (sessionWaits(session) || session.idle)
    return {
      label: sessionActivityLabel(session),
      detail: tool === undefined ? "" : presentTool(tool).subject,
      since: Option.none<string>(),
    };
  if (tool === undefined) return { label: "Working", detail: "", since: Option.none<string>() };
  const view = presentTool(tool);
  return {
    label: callActivityLabel(view),
    detail: view.subject,
    since: Option.map(tool.start, ({ receivedAt }) => receivedAt),
  };
};

/** Returns the most recently active live child session, else the parent session. */
const currentSession = (
  sessions: ReadonlyArray<TranscriptSession>,
): TranscriptSession | undefined => {
  const live = sessions.filter(({ status }) => status === "Live");
  const children = live
    .filter(({ session }) => session._tag === "ChildSession")
    .sort((left, right) => right.latestSequence - left.latestSequence);
  return children[0] ?? live.find(({ session }) => session._tag === "ParentSession");
};

type CurrentActivityProps = { readonly chapter: Chapter };

export const CurrentActivity = ({ chapter }: CurrentActivityProps) => {
  const now = useNow(1_000);
  const session = currentSession(chapter.sessions);
  const activity: Activity =
    session === undefined
      ? {
          label: "Attempt starting",
          detail: "",
          since: Option.none(),
        }
      : describeActivity(session);
  // A command that still runs keeps the running mark.
  const waits = session !== undefined && sessionWaits(session) && activity.detail === "";
  return (
    <div role="status" aria-label="Current activity" className="min-w-0 space-y-0.5 text-xs">
      <p className="flex min-w-0 items-center gap-2">
        {waits ? (
          <PauseIcon weight="bold" aria-hidden="true" className="size-3 shrink-0 text-needs-you" />
        ) : (
          <UsineMark running className="size-3 text-run-active" />
        )}
        {session !== undefined && (
          <span className="shrink-0 font-medium text-foreground">
            {session.session._tag === "ParentSession" ? "Parent" : session.session.agent}
          </span>
        )}
        <span className="min-w-0 truncate text-muted-foreground">{activity.label}</span>
        {Option.match(activity.since, {
          onNone: () => null,
          onSome: (since) => (
            <TextTooltip text={`Started ${timestampLabel(since)}`}>
              <span
                aria-live="off"
                className="ml-auto shrink-0 font-mono tabular-nums text-muted-foreground"
              >
                {elapsedActivity(since, now)}
              </span>
            </TextTooltip>
          ),
        })}
      </p>
      {activity.detail !== "" && (
        <TextTooltip text={activity.detail} repeats>
          <p className="truncate pl-5 font-mono text-muted-foreground">{activity.detail}</p>
        </TextTooltip>
      )}
      {Option.match(chapter.lastActivityAt, {
        onNone: () => null,
        onSome: (at) => (
          <p aria-live="off" className="pl-5 text-muted-foreground">
            Last activity {elapsedActivity(at, now)} ago
          </p>
        ),
      })}
      {chapter.connectivity.map((warning) => (
        <ConnectivityLine
          key={
            warning._tag === "WorkerSilent" ? warning.worker : `${warning.agent}:${warning.since}`
          }
          warning={warning}
          now={now}
        />
      ))}
    </div>
  );
};

type ConnectivityLineProps = {
  readonly warning: ConnectivityWarning;
  readonly now: number;
};

const ConnectivityLine = ({ warning, now }: ConnectivityLineProps) => {
  const line = Match.valueTags(warning, {
    WorkerSilent: ({ worker, lastAnsweredAt }) => ({
      text: `${worker} silent since ${clockLabel(lastAnsweredAt)}`,
      since: lastAnsweredAt,
      detail: null,
    }),
    ProviderRetrying: ({ agent, retries, since, message }) => ({
      text: `${agent}: provider unreachable, ${retriesLabel(retries)} since ${clockLabel(since)}`,
      since,
      detail: message,
    }),
  });
  return (
    <>
      <p className="flex min-w-0 items-baseline gap-2 pl-5">
        <span className="min-w-0 text-warning">
          <span className="sr-only">Warning: </span>
          {line.text}
        </span>
        <TextTooltip text={`Since ${timestampLabel(line.since)}`}>
          <span
            aria-live="off"
            className="ml-auto shrink-0 font-mono tabular-nums text-muted-foreground"
          >
            {elapsedActivity(line.since, now)}
          </span>
        </TextTooltip>
      </p>
      {line.detail !== null && (
        <TextTooltip text={line.detail} repeats>
          <p className="truncate pl-5 text-muted-foreground">{line.detail}</p>
        </TextTooltip>
      )}
    </>
  );
};
