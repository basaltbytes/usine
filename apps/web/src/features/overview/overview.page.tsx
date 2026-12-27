import { useInstanceCan } from "~/lib/permissions";
import { DismissedNeeds } from "~/features/overview/components/dismissed-needs";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { NeedView } from "@usine/api/needs";
import type { RepositoryPollView } from "@usine/api/desk";
import { ErrorAlert } from "~/components/error-alert";
import { Page, PageHeading } from "~/components/page";
import { Link } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { useNow } from "~/hooks/use-now";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import {
  deskCounts,
  lastCheckedLabel,
  noProjectsCopy,
  overviewRefreshFailed,
} from "~/features/overview/strings";
import { LastOutcomes } from "~/features/overview/components/last-outcomes";
import { NotMoving } from "~/features/overview/components/not-moving";
import { deskQuery } from "~/lib/desk/queries";
import { RunningNow } from "~/features/overview/components/running-now";
import { DeskSection, EmptyLine } from "~/components/overview/section";
import { Statistics } from "~/features/overview/components/statistics/statistics";
import { WorkersLine } from "~/features/overview/components/workers-line";
import { showsStatistics, useShowsView } from "~/hooks/use-web-pages";

const NoProjects = () => {
  const linked = useShowsView("configuration");
  const can = useInstanceCan();
  return (
    <section className="flex flex-col items-start gap-3">
      <div className="flex max-w-prose flex-col gap-1">
        <h2 className="text-md font-medium">{noProjectsCopy.title}</h2>
        <p className="text-muted-foreground">{noProjectsCopy.description}</p>
      </div>
      {linked && can.createEntity.project.allowed && (
        <Button variant="outline" render={<Link to="/projects/new" />}>
          {noProjectsCopy.action}
        </Button>
      )}
    </section>
  );
};

type DeskNeedsYouProps = {
  readonly needs: ReadonlyArray<NeedView>;
  readonly dismissedNeeds?: ReadonlyArray<NeedView>;
  readonly polls: ReadonlyArray<RepositoryPollView>;
  readonly now: number;
};

export const DeskNeedsYou = ({ needs, dismissedNeeds = [], polls, now }: DeskNeedsYouProps) => (
  <DeskSection
    id="desk-needs-you"
    title="Needs attention"
    count={needs.length}
    countTone="needs-you"
    note={lastCheckedLabel(polls, now) ?? undefined}
  >
    {needs.length === 0 ? (
      <EmptyLine>Nothing needs attention</EmptyLine>
    ) : (
      <NeedsYou needs={needs} />
    )}
    <DismissedNeeds needs={dismissedNeeds} />
  </DeskSection>
);

/**
 * Renders the Overview page at `/`, with Statistics first unless `settings.web_pages` is
 * `essential`. Needs attention reads the overview query, Statistics its own queries, and the other
 * sections the desk query.
 */
export const Desk = () => {
  const { data: overview } = useSuspenseQuery(overviewQuery());
  const { data: attention } = useSuspenseQuery(attentionQuery());
  const desk = useSuspenseQuery(deskQuery());
  const now = useNow(15_000);
  const readOnly = overview._tag === "NeedsSetup";
  return (
    <Page width="full" list>
      <div className="flex flex-col gap-9 pb-2">
        <PageHeading title="Overview" counts={deskCounts(desk.data)} />
        {overview.projects.length === 0 && <NoProjects />}
        {showsStatistics(overview.webPages) && <Statistics />}
        <DeskNeedsYou
          dismissedNeeds={attention.dismissedNeeds}
          needs={attention.needsYou}
          polls={desk.data.polls}
          now={now}
        />
        {desk.isError && <ErrorAlert title={overviewRefreshFailed} message={desk.error.message} />}
        <DeskSection id="desk-running" title="Running" count={desk.data.running.length}>
          <RunningNow running={desk.data.running} workers={desk.data.workers} now={now} />
        </DeskSection>
        <DeskSection id="desk-not-moving" title="Stalled" count={desk.data.notMoving.length}>
          <NotMoving
            stalled={desk.data.notMoving}
            now={now}
            readOnly={readOnly}
            polled={desk.data.polls.some(({ polledAt }) => polledAt !== null)}
          />
        </DeskSection>
        <DeskSection id="desk-outcomes" title="Recent runs">
          <LastOutcomes outcomes={desk.data.lastOutcomes} now={now} />
        </DeskSection>
        {desk.data.workers.length > 0 && <WorkersLine workers={desk.data.workers} now={now} />}
      </div>
    </Page>
  );
};
