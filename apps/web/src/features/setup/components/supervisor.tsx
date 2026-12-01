import { useQuery } from "@tanstack/react-query";
import type { Harness } from "@usine/core/agent/brain";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { useState } from "react";
import { BrainLine } from "~/components/brain-line";
import type { SupervisorDraft } from "~/components/configuration/supervisor-fields";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { SupervisorForm } from "~/features/setup/components/supervisor-form";
import { runtimeQuery } from "~/features/setup/queries";
import { supervisorCopy } from "~/features/setup/strings";
import { rejectionMessage } from "~/lib/api";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";
import { conversationStatusQuery } from "~/lib/conversations/queries";

/**
 * Returns the brain that the supervisor's fields start from: the first agent's whose harness is
 * one of `harnesses`, or none with effort `medium`.
 */
const startingBrain = (
  configuration: ConfigurationView,
  harnesses: ReadonlyArray<Harness>,
): SupervisorDraft => {
  const agent = configuration.agents.find(({ harness }) => harnesses.includes(harness));
  return agent === undefined
    ? { harness: "", model: "", effort: "medium" }
    : { harness: agent.harness, model: agent.model, effort: agent.effort };
};

/**
 * The supervisor's status once the runtime is active, which runs the host's checks, and before
 * that, when usine checks the host.
 */
const SupervisorStatus = () => {
  const runtime = useQuery(runtimeQuery());
  const status = useQuery({ ...conversationStatusQuery(), enabled: runtime.data === true });
  if (runtime.data === false)
    return <p className="text-muted-foreground">{supervisorCopy.beforeActivation}</p>;
  if (status.error !== null) return <ErrorAlert message={rejectionMessage(status.error)} />;
  if (status.data === undefined) return null;
  return status.data.state === "ready" ? (
    <p>{supervisorCopy.ready}</p>
  ) : (
    <p className="text-muted-foreground">
      <span className="font-medium text-foreground">{supervisorCopy.notReady}</span>{" "}
      {status.data.reason}
    </p>
  );
};

type SupervisorChoiceProps = {
  readonly configuration: ConfigurationView;
  readonly harnesses: ReadonlyArray<Harness>;
};

/** The configured supervisor with its status and **Change**, or the fields that set it. */
const SupervisorChoice = ({ configuration, harnesses }: SupervisorChoiceProps) => {
  const [editing, setEditing] = useState(false);
  const configured = configuration.settings.supervisor;
  if (configured === null)
    return (
      <SupervisorForm
        initial={startingBrain(configuration, harnesses)}
        saved={() => setEditing(false)}
      />
    );
  if (editing)
    return (
      <SupervisorForm
        initial={{
          harness: configured.harness,
          model: configured.model,
          effort: configured.effort,
        }}
        saved={() => setEditing(false)}
        cancel={() => setEditing(false)}
      />
    );
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <BrainLine brain={configured} />
        <Button variant="outline" onClick={() => setEditing(true)}>
          {supervisorCopy.change}
        </Button>
      </div>
      <SupervisorStatus />
    </div>
  );
};

/**
 * Setup's optional Supervisor section: it saves `settings.supervisor`, and shows the supervisor's
 * status once the runtime is active.
 */
export const SupervisorSetup = () => {
  const configuration = useQuery(configurationQuery());
  const capabilities = useQuery(capabilitiesQuery());
  const failure = configuration.error ?? capabilities.error;
  return (
    <section className="space-y-3" aria-labelledby="supervisor-title">
      <h2 id="supervisor-title" className="text-md font-semibold">
        {supervisorCopy.title}
      </h2>
      <p className="text-muted-foreground">{supervisorCopy.help}</p>
      {failure !== null && <ErrorAlert message={rejectionMessage(failure)} />}
      {configuration.data !== undefined && capabilities.data !== undefined && (
        <SupervisorChoice
          configuration={configuration.data}
          harnesses={capabilities.data.supervisorHarnesses}
        />
      )}
    </section>
  );
};
