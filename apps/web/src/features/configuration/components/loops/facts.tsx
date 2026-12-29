import { Link } from "@tanstack/react-router";
import { WarningIcon } from "@phosphor-icons/react";
import type { ConfigurationView, LoopFileView } from "@usine/api/configuration";
import { RepositoryLink } from "~/features/configuration/components/loops/repository-link";
import { Fact, Facts, Unset, WorkersFact } from "~/features/configuration/components/section";
import { eligibleWorkers, showsWorkerTargets } from "~/features/configuration/lib/worker-targets";
import {
  approvalLabel,
  permissionsLabel,
  workerTargetsCopy,
} from "~/features/configuration/strings";
import { BrainLine } from "~/components/brain-line";
import { useShowsView } from "~/hooks/use-web-pages";
import { useStream } from "~/lib/configuration/capabilities";

const labelMoments = [
  { key: "onStart", label: "When an attempt starts" },
  { key: "onQuestion", label: "On a question" },
  { key: "onBlocked", label: "On a blocker" },
] as const;

type LabelChangeTextProps = {
  readonly add: ReadonlyArray<string>;
  readonly remove: ReadonlyArray<string>;
};

const LabelNames = ({ labels }: { readonly labels: ReadonlyArray<string> }) =>
  labels.map((label, index) => (
    <span key={label}>
      {index > 0 && ", "}
      <code className="font-mono text-xs">{label}</code>
    </span>
  ));

const LabelChangeText = ({ add, remove }: LabelChangeTextProps) => (
  <>
    {remove.length > 0 && (
      <>
        remove <LabelNames labels={remove} />
      </>
    )}
    {add.length > 0 && (
      <>
        {remove.length > 0 ? "; add " : "add "}
        <LabelNames labels={add} />
      </>
    )}
    {add.length + remove.length === 0 && <Unset>no change</Unset>}
  </>
);

type LoopFactsProps = {
  readonly loop: LoopFileView;
  readonly configuration: ConfigurationView;
};

export const LoopFacts = ({ loop, configuration }: LoopFactsProps) => {
  const project = configuration.projects.find((project) => loop.name.startsWith(`${project.id}/`));
  const agent = configuration.agents.find(({ name }) => name === loop.agent);
  const stream = useStream(loop.stream);
  // The essential pages hide the project's Settings and the agent pages, so the names aren't links.
  const linked = useShowsView("configuration");
  return (
    <Facts>
      {project !== undefined && (
        <Fact label="Project">
          {linked ? (
            <Link
              to="/projects/$project/settings"
              params={{ project: project.id }}
              className="text-primary hover:underline"
            >
              {project.name}
            </Link>
          ) : (
            project.name
          )}
        </Fact>
      )}
      <Fact label="Agent">
        {linked ? (
          <Link
            to="/configuration/agents/$agent"
            params={{ agent: loop.agent }}
            className="text-primary hover:underline"
          >
            {loop.agent}
          </Link>
        ) : (
          loop.agent
        )}
        {agent !== undefined && (
          <p className="mt-0.5 font-mono text-xs text-muted-foreground">
            <BrainLine brain={agent} />
          </p>
        )}
      </Fact>
      {showsWorkerTargets(configuration) && (
        <WorkersFact
          workers={eligibleWorkers(loop, agent)}
          any={workerTargetsCopy.any}
          note={
            agent === undefined || agent.workers === null
              ? undefined
              : workerTargetsCopy.fromAgent(agent.name)
          }
        />
      )}
      <Fact label="Repositories">
        {loop.repositories.length === 0 ? (
          <Unset>No registered repository matches the selector</Unset>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {loop.repositories.map((repository) => (
              <li key={repository}>
                <RepositoryLink repository={repository} />
              </li>
            ))}
          </ul>
        )}
      </Fact>
      <Fact label="Approval">
        {approvalLabel(loop.approval)}
        {loop.approval !== "none" && loop.approval !== "required" && (
          <code className="block text-xs wrap-anywhere">{loop.approval}</code>
        )}
      </Fact>
      <Fact label="Max cycles">
        <span className="tabular-nums">{loop.maxCycles}</span>{" "}
        <Unset>runs per item before a reset</Unset>
      </Fact>
      <Fact label="Permissions">{permissionsLabel[loop.permissions]}</Fact>
      {stream?.loopKeys.includes("check") === true && (
        <Fact label="Check run">
          {loop.check === null ? (
            <Unset>None</Unset>
          ) : (
            <code className="font-mono text-xs">{loop.check}</code>
          )}
        </Fact>
      )}
      <Fact label="Label changes">
        {loop.labels === null ? (
          <Unset>None; the agent changes the labels</Unset>
        ) : (
          <>
            <ul className="flex flex-col gap-0.5">
              {labelMoments.map(({ key, label }) => {
                const change = loop.labels?.[key] ?? null;
                return (
                  <li key={key}>
                    {label}:{" "}
                    {change === null ? (
                      <Unset>no change</Unset>
                    ) : (
                      <LabelChangeText add={change.add} remove={change.remove} />
                    )}
                  </li>
                );
              })}
            </ul>
            {loop.labels.outcomes.length > 0 && (
              <>
                <p className="mt-2">When the run succeeds with an outcome:</p>
                <ul className="flex flex-col gap-1">
                  {loop.labels.outcomes.map((outcome) => (
                    <li key={outcome.name}>
                      <code className="font-mono text-xs">{outcome.name}</code>:{" "}
                      {outcome.add.length + outcome.remove.length === 0 ? (
                        <Unset>no change</Unset>
                      ) : (
                        <LabelChangeText add={outcome.add} remove={outcome.remove} />
                      )}
                      <span className="block text-xs text-muted-foreground">{outcome.when}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {loop.undeclaredLabelChanges.length > 0 && (
              <p className="mt-1 flex items-start gap-1.5 text-xs text-muted-foreground">
                <WarningIcon weight="fill" className="mt-0.5 size-3 shrink-0 text-warning" />
                <span>Not declared: {loop.undeclaredLabelChanges.join(", ")}</span>
              </p>
            )}
          </>
        )}
      </Fact>
      <Fact label="Priority">
        {loop.priority === null ? (
          <Unset>0; ties use lane order</Unset>
        ) : (
          <>
            <span className="tabular-nums">{loop.priority}</span>{" "}
            <Unset>higher values go first; ties use lane order</Unset>
          </>
        )}
      </Fact>
      <Fact label="Step">
        <code className="font-mono text-xs">{loop.step}</code>
      </Fact>
    </Facts>
  );
};
