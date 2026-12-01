import { useQuery } from "@tanstack/react-query";
import type { Harness } from "@usine/core/agent/brain";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { useRef, useState } from "react";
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

type SupervisorStatusProps = {
  /** Whether `settings.supervisor` is set, so that the status says something about it. */
  readonly configured: boolean;
};

/**
 * Before the runtime is active, says that usine checks the host then. Once it is, which runs the
 * host's checks, the status of a configured supervisor.
 */
const SupervisorStatus = ({ configured }: SupervisorStatusProps) => {
  const runtime = useQuery(runtimeQuery());
  const status = useQuery({
    ...conversationStatusQuery(),
    enabled: configured && runtime.data === true,
  });
  if (runtime.data === false)
    return <p className="text-muted-foreground">{supervisorCopy.beforeActivation}</p>;
  if (!configured) return null;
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
  // The control that takes the focus when it mounts: the harness after Change, and Change after
  // Cancel or a save.
  const pendingFocus = useRef<"harness" | "change" | null>(null);
  const focusOnMount = (target: "harness" | "change") => (node: HTMLElement | null) => {
    if (node === null || pendingFocus.current !== target) return;
    pendingFocus.current = null;
    node.focus();
  };
  const close = () => {
    pendingFocus.current = "change";
    setEditing(false);
  };
  const configured = configuration.settings.supervisor;
  if (configured === null || editing)
    return (
      <div className="space-y-4">
        {configured === null ? (
          <SupervisorForm initial={startingBrain(configuration, harnesses)} saved={close} />
        ) : (
          <SupervisorForm
            initial={{
              harness: configured.harness,
              model: configured.model,
              effort: configured.effort,
            }}
            saved={close}
            cancel={close}
            harnessRef={focusOnMount("harness")}
          />
        )}
        <SupervisorStatus configured={false} />
      </div>
    );
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <BrainLine brain={configured} />
        <Button
          ref={focusOnMount("change")}
          variant="outline"
          onClick={() => {
            pendingFocus.current = "harness";
            setEditing(true);
          }}
        >
          {supervisorCopy.change}
        </Button>
      </div>
      <SupervisorStatus configured />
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
