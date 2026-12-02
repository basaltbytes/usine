import { useQuery } from "@tanstack/react-query";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { type ReactNode, useRef, useState } from "react";
import { BrainLine } from "~/components/brain-line";
import type { SupervisorDraft } from "~/components/configuration/supervisor-fields";
import { ErrorAlert } from "~/components/error-alert";
import { StatusNote } from "~/components/status-note";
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
  /** Whether the supervisor is ready, or `undefined` until its status has been read. */
  readonly ready: boolean | undefined;
  /** Whether the runtime is active, or `undefined` while that reads. */
  readonly runtime: boolean | undefined;
};

/**
 * The configured supervisor's status as an icon and a word. Before the runtime is active, which
 * runs the host's checks, it says when usine checks.
 */
const SupervisorStatus = ({ ready, runtime }: SupervisorStatusProps) => {
  if (runtime === false)
    return <StatusNote tone="pending">{supervisorCopy.beforeActivation}</StatusNote>;
  if (ready === undefined) return null;
  return ready ? (
    <StatusNote tone="success">{supervisorCopy.ready}</StatusNote>
  ) : (
    <StatusNote tone="warning">{supervisorCopy.notReady}</StatusNote>
  );
};

type ConfiguredSupervisorProps = {
  readonly brain: Pick<BrainSpec, "harness" | "model" | "effort">;
  /** The **Change** button, which the caller focuses. */
  readonly change: ReactNode;
};

/**
 * The configured supervisor on one line: its brain, its status, and **Change**. A status that
 * isn't ready has its reason under the line.
 */
const ConfiguredSupervisor = ({ brain, change }: ConfiguredSupervisorProps) => {
  const runtime = useQuery(runtimeQuery());
  const status = useQuery({ ...conversationStatusQuery(), enabled: runtime.data === true });
  const reason = status.data?.state === "ready" ? null : (status.data?.reason ?? null);
  return (
    <div className="space-y-2">
      <div className="flex min-h-7 flex-wrap items-center gap-x-4 gap-y-2">
        <BrainLine brain={brain} />
        <SupervisorStatus
          ready={status.data === undefined ? undefined : status.data.state === "ready"}
          runtime={runtime.data}
        />
        <span className="ml-auto">{change}</span>
      </div>
      {status.error !== null && <ErrorAlert message={rejectionMessage(status.error)} />}
      {reason !== null && <p className="text-xs text-muted-foreground">{reason}</p>}
    </div>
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
  if (configured === null)
    return <SupervisorForm initial={startingBrain(configuration, harnesses)} saved={close} />;
  if (editing)
    return (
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
    );
  return (
    <ConfiguredSupervisor
      brain={configured}
      change={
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
      }
    />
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
      <div className="space-y-1">
        <div className="flex items-baseline gap-2">
          <h2 id="supervisor-title" className="text-md font-semibold">
            {supervisorCopy.title}
          </h2>
          <span className="text-xs text-muted-foreground">{supervisorCopy.optional}</span>
        </div>
        <p className="text-muted-foreground">{supervisorCopy.help}</p>
      </div>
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
