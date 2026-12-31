import { HarnessName } from "~/components/harness-name";
import { StatusBadge } from "~/components/status-badge";
import { workerPausedDetail, workerPausedLabel } from "~/lib/workers/strings";
import { PreflightAction } from "./action";
import { preflightTiming } from "~/features/configuration/strings";
import { entityKey } from "~/features/configuration/lib/entities";
import { Link } from "@tanstack/react-router";
import type { ConfigurationView, WorkerSlotsView } from "@usine/api/configuration";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { CheckRow } from "~/features/configuration/components/workers/check-row";
import { PreflightFindings } from "~/features/configuration/components/workers/findings";
import { WorkerAttempts } from "~/features/configuration/components/workers/attempts";
import { Machines } from "~/features/configuration/components/workers/machines";
import {
  ConfigurationPage,
  DetailColumns,
  DetailSection,
  Missing,
} from "~/features/configuration/components/section";
import { SlotCells } from "~/features/configuration/components/workers/slots";
import { WorkerFacts } from "~/features/configuration/components/workers/facts";
import {
  plural,
  provisionedHarnessCheckDescription,
  workerKindLabel,
} from "~/features/configuration/strings";

const slotsLabel = ({ capacity, leased }: WorkerSlotsView): string =>
  `${leased} of ${plural(capacity, "slot")} in use`;

type WorkerDetailProps = {
  readonly name: string;
  readonly configuration: ConfigurationView;
};

export const WorkerDetail = ({ name, configuration }: WorkerDetailProps) => {
  const worker = configuration.workers.find((candidate) => candidate.name === name);
  if (worker === undefined)
    return (
      <ConfigurationPage entity={entityKey("worker", name)} title={name}>
        <Missing title="Worker not found">
          Instance &gt; Workers has no worker {name}.{" "}
          <Link to="/configuration/workers" className="text-primary hover:underline">
            See all workers
          </Link>
          .
        </Missing>
      </ConfigurationPage>
    );
  const checks = [
    ...(worker.prerequisites === null
      ? []
      : [
          {
            key: "worker",
            subject: "Worker",
            detail:
              worker.provisioner !== null
                ? "Provider, gateway, and credentials"
                : worker.kind === "ssh"
                  ? "Machine, Git, memory, gateway, credentials, and Docker"
                  : "Machine, Git, memory, gateway, and credentials",
            check: worker.prerequisites,
          },
        ]),
    ...worker.harnesses.map(({ harness, check }) => ({
      key: harness,
      subject: <HarnessName harness={harness} />,
      detail: "Harness installed and logged in",
      check,
    })),
  ];
  return (
    <ConfigurationPage
      entity={entityKey("worker", name)}
      title={worker.name}
      marks={
        <>
          {worker.paused && <StatusBadge state="paused" label={workerPausedLabel} />}
          <span className="text-sm text-muted-foreground">
            {workerKindLabel[worker.kind]} worker
          </span>
        </>
      }
    >
      <DetailColumns facts={<WorkerFacts worker={worker} />}>
        <DetailSection title="Slots">
          {worker.paused && <p>{workerPausedDetail}</p>}
          {worker.slots === null ? (
            <p className="text-muted-foreground">No attempts run until the GitHub App is set up.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <SlotCells slots={worker.slots} />
              <p className="tabular-nums">{slotsLabel(worker.slots)}</p>
            </div>
          )}
        </DetailSection>
        <WorkerAttempts worker={worker.name} />
        {worker.provisioner !== null && <Machines worker={worker} />}
        <DetailSection title="Preflight" aside={preflightTiming}>
          <PreflightAction worker={worker} />
          {worker.provisioner !== null && (
            <p className="text-muted-foreground">{provisionedHarnessCheckDescription}</p>
          )}
          {checks.length === 0 ? (
            <p className="text-muted-foreground">No preflight since usine up started.</p>
          ) : (
            <div className="@container -mx-2">
              <Table>
                <TableHeader>
                  <TableRow variant="static">
                    <TableHead>Check</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="hidden @2xl:table-cell">Checked</TableHead>
                    <TableHead className="hidden @2xl:table-cell">Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {checks.map(({ key, subject, detail, check }) => (
                    <CheckRow key={key} subject={subject} detail={detail} check={check} />
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <PreflightFindings findings={worker.findings} />
        </DetailSection>
      </DetailColumns>
    </ConfigurationPage>
  );
};
