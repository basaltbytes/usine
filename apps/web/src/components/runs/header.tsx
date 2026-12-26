import { OpenedIssue, SourceItem } from "~/components/item/source";
import { CiHandoffLine, CiWaitLine } from "~/components/runs/ci";
import {
  ArrowsClockwiseIcon,
  CoinsIcon,
  HardDrivesIcon,
  RobotIcon,
  TimerIcon,
} from "@phosphor-icons/react";
import type { NavigationView } from "@usine/api/overview";
import type { RunDetailView, RunDurationView, RunView } from "@usine/api/run";
import { Option } from "effect";
import type { ComponentProps, ReactNode } from "react";
import { ItemHeading } from "~/components/item/heading";
import { taskCard } from "~/components/item/identity";
import { PullRequestMarks } from "~/components/item/pull-request-marks";
import { PageFact, PageHeader } from "~/components/page";
import { StateMark } from "~/components/status-badge";
import { useNow } from "~/hooks/use-now";
import { durationLabel } from "~/lib/strings";
import { providerLabel, providerMachineNoun } from "~/lib/workers/strings";
import { useReconnection } from "~/hooks/runs/reconnection";
import { runStateLine } from "~/lib/runs/strings";
import { type RunItem, runHeaderItems, runItem } from "~/lib/runs/item";
import { cn } from "~/lib/utils";
import { UsageFact } from "~/components/runs/usage";
import { PersonalTokenLine } from "~/components/runs/personal-token";
import { RunWho } from "~/components/runs/who";
import { TextTooltip } from "~/components/text-tooltip";

/** Returns the Item's title, or the Loop and repository if the Run has no Item or its title is unknown. */
const runTitleText = (run: Pick<RunView, "loop" | "repository">, item: Option.Option<RunItem>) =>
  Option.getOrElse(
    Option.flatMap(item, ({ title }) => title),
    () => `${run.loop} on ${run.repository}`,
  );

type LiveDurationProps = { readonly endedMillis: number; readonly since: string };

const LiveDuration = ({ endedMillis, since }: LiveDurationProps) => {
  const now = useNow(1_000);
  return <>{durationLabel(endedMillis + Math.max(0, now - Date.parse(since)))}</>;
};

type DurationProps = { readonly duration: RunDurationView };

/** Renders the total Attempt time, which keeps counting while an Attempt runs. */
export const Duration = ({ duration }: DurationProps) => (
  <TextTooltip
    text={
      duration.unmeasured === 0
        ? "Total attempt time"
        : `${duration.unmeasured} ${duration.unmeasured === 1 ? "attempt" : "attempts"} not counted: no recorded end time`
    }
  >
    <span className="font-mono text-xs tabular-nums">
      {duration.unmeasured > 0 && "at least "}
      {duration.runningSince === null ? (
        durationLabel(duration.endedMillis)
      ) : (
        <LiveDuration endedMillis={duration.endedMillis} since={duration.runningSince} />
      )}
    </span>
  </TextTooltip>
);

type AttemptMachineProps = { readonly detail: RunDetailView };

/** Renders the provider ID of the machine that the newest Attempt runs on, if it has one. */
const AttemptMachine = ({ detail }: AttemptMachineProps) => {
  const { machine, run } = detail;
  if (machine === null || machine.state !== "ready" || machine.id === null) return null;
  if (machine.attemptId === null || machine.attemptId !== run.attempts.at(-1)?.id) return null;
  return (
    <TextTooltip
      text={`${providerLabel[machine.provider]} ${providerMachineNoun[machine.provider]} ${machine.id}`}
    >
      <span className="font-mono text-xs">{machine.id}</span>
    </TextTooltip>
  );
};

type RunHeaderProps = {
  readonly detail: RunDetailView;
  readonly overview: NavigationView | undefined;
  /** `page` shows tokens and puts the actions beside the heading from `lg`; `drawer` puts them under it. */
  readonly placement: "page" | "drawer";
  /** Whether the title and state get the drawer-to-page view transition names; only one visible header can have them. */
  readonly shared: boolean;
  readonly actions: ReactNode;
  /** The heading element, such as the drawer's dialog title; `h1` by default. */
  readonly as?: ComponentProps<typeof ItemHeading>["as"];
  readonly className?: string;
};

/**
 * Renders a Run's header: the Loop and Agent, the Task's name, then the state, the Run's pull
 * request, and once an Attempt has started, the duration, tokens on the page, and Worker.
 */
export const RunHeader = ({
  detail,
  overview,
  placement,
  shared,
  actions,
  as,
  className,
}: RunHeaderProps) => {
  const { run } = detail;
  const reconnection = useReconnection(run);
  const item = runItem(run, overview, detail.eventPayload);
  const items = runHeaderItems(run, item, taskCard(overview, run.itemKey), detail.settledItemState);
  return (
    <PageHeader
      actionsBeside={placement === "page" ? "lg" : "never"}
      {...(className === undefined ? {} : { className })}
      eyebrow={
        <>
          <PageFact icon={ArrowsClockwiseIcon} title="Loop">
            {run.loop}
          </PageFact>
          <PageFact icon={RobotIcon} title="Agent">
            <RunWho agent={run.agent} brain={run.attempts.at(-1)?.brain ?? run.agentBrain} />
          </PageFact>
        </>
      }
      heading={
        <ItemHeading
          variant="page"
          item={items.heading}
          title={Option.getOrElse(items.title, () => runTitleText(run, item))}
          {...(as === undefined ? {} : { as })}
          {...(shared ? { style: { viewTransitionName: "run-title" } } : {})}
        />
      }
      facts={
        <>
          <span
            className={cn(
              "inline-flex items-center gap-2 font-medium text-foreground",
              shared && "[view-transition-name:run-state]",
            )}
          >
            <StateMark state={run.state._tag} className="ml-0.75" />
            {run.handoff !== null ? (
              <CiHandoffLine run={run} />
            ) : run.ciWait === null ? (
              runStateLine(run, detail.unconfirmedStop, detail.machine)
            ) : (
              <CiWaitLine run={run} />
            )}
          </span>
          {/* The state line already has the longer sentence once a try has failed. */}
          {reconnection !== null && run.reconnecting === null && (
            <span role="status">{reconnection}</span>
          )}
          {Option.isNone(item) && <SourceItem item={run.item} />}
          <PullRequestMarks pullRequests={Option.toArray(items.pullRequest)} />
          {run.issues.map((issue) => (
            <OpenedIssue key={issue.number} issue={issue} />
          ))}
          {detail.worker !== null && (
            <>
              <PageFact icon={TimerIcon}>
                <Duration duration={detail.duration} />
              </PageFact>
              {placement === "page" && detail.usage.sessions.length > 0 && (
                <PageFact icon={CoinsIcon}>
                  <UsageFact usage={detail.usage} attempts={run.attempts} />
                </PageFact>
              )}
              <PageFact
                icon={HardDrivesIcon}
                title="Worker"
                trailing={<AttemptMachine detail={detail} />}
              >
                {detail.worker}
              </PageFact>
            </>
          )}
          {run.loopPaused && <span>Loop paused</span>}
          {run.approvalReason !== null && (
            <span className="basis-full text-xs wrap-anywhere">{run.approvalReason}</span>
          )}
          <PersonalTokenLine token={detail.personalToken} />
        </>
      }
      actions={actions}
    />
  );
};
