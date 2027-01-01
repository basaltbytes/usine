import { loopParams } from "~/lib/configuration/loops";
import { HarnessName } from "~/components/harness-name";
import { useCanEditEntity } from "~/features/configuration/hooks/can-edit";
import { entityKey } from "~/features/configuration/lib/entities";
import { Link } from "@tanstack/react-router";
import { EFFORT_OPTION } from "@usine/core/agent/brain";
import type { AgentFileView, ConfigurationView, InvalidAgentView } from "@usine/api/configuration";
import { FillCell } from "~/components/fill-cell";
import { Markdown } from "~/components/markdown";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { emptyListCopy, plural, workerTargetsCopy } from "~/features/configuration/strings";
import { showsWorkerTargets } from "~/features/configuration/lib/worker-targets";
import { ListEmpty } from "~/features/configuration/components/list-empty";
import { AgentModels } from "~/features/configuration/components/agent-models";
import {
  ModelWarningAlert,
  ModelWarningMark,
} from "~/features/configuration/components/model-warnings";
import { FileError } from "~/features/configuration/components/file-error";
import {
  ConfigurationPage,
  DetailColumns,
  DetailSection,
  Fact,
  Facts,
  Missing,
  NotLoaded,
  Unset,
  WorkersFact,
} from "~/features/configuration/components/section";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { modelLine } from "~/lib/strings";
import { TextTooltip } from "~/components/text-tooltip";

const agentCounts = (configuration: ConfigurationView): string =>
  [
    plural(configuration.agents.length, "agent"),
    ...(configuration.invalidAgents.length > 0
      ? [`${configuration.invalidAgents.length} not loaded`]
      : []),
  ].join(", ");

type AgentRowProps = { readonly agent: AgentFileView };

const AgentRow = ({ agent }: AgentRowProps) => {
  const params = { agent: agent.name };
  const effort = agent.options.find(({ id }) => id === EFFORT_OPTION);
  const others = agent.options.filter((option) => option !== effort);
  return (
    <OpeningRow>
      <TableCell size="roomy">
        <Link
          to="/configuration/agents/$agent"
          params={params}
          data-row-link
          className={rowLinkClass}
        >
          {agent.name}
        </Link>
      </TableCell>
      <TableCell>
        <HarnessName harness={agent.harness} />
      </TableCell>
      <TableCell variant="mono">
        <span className="inline-flex items-center gap-1.5">
          {modelLine({ model: agent.model, options: others })}
          <ModelWarningMark warnings={agent.modelWarnings} />
        </span>
      </TableCell>
      <TableCell className="hidden sm:table-cell">{effort?.valueLabel}</TableCell>
      <FillCell tone="muted" className="hidden whitespace-normal md:table-cell">
        {agent.loops.length === 0 ? "No loop" : agent.loops.join(", ")}
      </FillCell>
    </OpeningRow>
  );
};

type InvalidAgentRowProps = { readonly agent: InvalidAgentView };

const InvalidAgentRow = ({ agent }: InvalidAgentRowProps) => {
  const params = { agent: agent.name };
  return (
    <OpeningRow>
      <TableCell size="roomy">
        <Link
          to="/configuration/agents/$agent"
          params={params}
          data-row-link
          className={rowLinkClass}
        >
          {agent.name}
        </Link>
      </TableCell>
      <TableCell>
        <NotLoaded />
      </TableCell>
      <TableCell colSpan={3} className="max-w-0">
        <TextTooltip text={agent.error.message} repeats>
          <p className="truncate text-destructive">{agent.error.message}</p>
        </TextTooltip>
      </TableCell>
    </OpeningRow>
  );
};

type AgentsListProps = { readonly configuration: ConfigurationView };

export const AgentsList = ({ configuration }: AgentsListProps) => {
  const empty = configuration.agents.length === 0 && configuration.invalidAgents.length === 0;
  return (
    <ConfigurationPage
      title="Agents"
      createKind="agent"
      empty={empty}
      counts={agentCounts(configuration)}
    >
      {empty ? (
        <ListEmpty {...emptyListCopy.agent} />
      ) : (
        <div className="-mx-2">
          <Table>
            <TableHeader>
              <TableRow variant="static">
                <TableHead>Agent</TableHead>
                <TableHead>Harness</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="hidden sm:table-cell">Effort</TableHead>
                <TableHead className="hidden md:table-cell">Loops</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {configuration.invalidAgents.map((agent) => (
                <InvalidAgentRow key={agent.file} agent={agent} />
              ))}
              {configuration.agents.map((agent) => (
                <AgentRow key={agent.name} agent={agent} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </ConfigurationPage>
  );
};

type AgentFactsProps = {
  readonly agent: AgentFileView;
  /** The project under which a loop without a project in its name opens. */
  readonly fallback: string;
  /** Whether the harness, model, and options are listed; false on a page whose form has them. */
  readonly brain: boolean;
  /** Whether the reader sees the agent's worker targets. */
  readonly workerTargets: boolean;
};

const AgentFacts = ({ agent, fallback, brain, workerTargets }: AgentFactsProps) => (
  <Facts>
    {brain && (
      <>
        <Fact label="Harness">
          <HarnessName harness={agent.harness} />
        </Fact>
        <Fact label="Model">
          <code className="font-mono text-xs">{agent.model}</code>
        </Fact>
        {agent.options.map(({ id, label, valueLabel }) => (
          <Fact key={id} label={label}>
            {valueLabel}
          </Fact>
        ))}
        {workerTargets && (
          <WorkersFact workers={agent.workers} any={workerTargetsCopy.anyLoopAllows} />
        )}
      </>
    )}
    <Fact label="Loops">
      {agent.loops.length === 0 ? (
        <Unset>No loop uses this agent</Unset>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {agent.loops.map((loop) => (
            <li key={loop}>
              <Link
                to="/projects/$project/loops/$loop"
                params={loopParams(loop, fallback)}
                className="text-primary hover:underline"
              >
                {loop}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Fact>
  </Facts>
);

type AgentDetailProps = {
  readonly name: string;
  readonly configuration: ConfigurationView;
};

/**
 * An agent's page; `name` is the agent file name without `.md`. A member who can edit the agent
 * gets the form of its harness, model, effort, and persona, then the loops that use it and its
 * model statistics. Another member reads the four values with them.
 */
export const AgentDetail = ({ name, configuration }: AgentDetailProps) => {
  const entity = entityKey("agent", name);
  const editable = useCanEditEntity(entity);
  const agent = configuration.agents.find((candidate) => candidate.name === name);
  if (agent !== undefined)
    return (
      <ConfigurationPage
        entity={entity}
        title={agent.name}
        file={agent.file}
        direct
        notice={<ModelWarningAlert warnings={agent.modelWarnings} />}
      >
        <DetailColumns
          facts={
            <AgentFacts
              agent={agent}
              fallback={configuration.projects[0]?.id ?? ""}
              brain={!editable}
              workerTargets={showsWorkerTargets(configuration)}
            />
          }
        >
          {!editable && (
            <DetailSection title="Persona" aside="Sent to the agent with every task">
              <Markdown className="max-w-[72ch] text-md">{agent.persona}</Markdown>
            </DetailSection>
          )}
          <AgentModels agent={agent} />
        </DetailColumns>
      </ConfigurationPage>
    );
  const invalid = configuration.invalidAgents.find((candidate) => candidate.name === name);
  if (invalid !== undefined)
    return (
      <ConfigurationPage
        entity={entity}
        title={invalid.name}
        marks={<NotLoaded />}
        file={invalid.file}
        direct
        notice={
          <FileError
            error={invalid.error}
            consequence="Loops that use this agent are not loaded."
          />
        }
      />
    );
  return (
    <ConfigurationPage entity={entity} title={name} direct>
      <Missing title="Agent not found">
        The configuration has no file <code>agents/{name}.md</code>.{" "}
        <Link to="/configuration/agents" className="text-primary hover:underline">
          See all agents
        </Link>
        .
      </Missing>
    </ConfigurationPage>
  );
};
