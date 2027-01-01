import { PencilSimpleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { BrainView } from "@usine/api/brain";
import type { Harness } from "@usine/core/agent/brain";
import type { ConfigurationView } from "@usine/api/configuration";
import { type ReactNode, useRef, useState } from "react";
import { BrandMarkIcon } from "~/components/brand-mark";
import type { SupervisorDraft } from "~/components/configuration/supervisor-fields";
import { ErrorAlert } from "~/components/error-alert";
import { StatusNote } from "~/components/status-note";
import { IconAction } from "~/components/icon-action";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemFooter,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "~/components/ui/item";
import { SupervisorForm } from "~/features/setup/components/supervisor-form";
import { runtimeQuery } from "~/features/setup/queries";
import { supervisorCopy } from "~/features/setup/strings";
import { rejectionMessage } from "~/lib/api";
import { modelLine } from "~/lib/strings";
import { brainDraft } from "~/lib/configuration/brain";
import { capabilitiesQuery, useHarnessShown } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";
import { conversationStatusQuery } from "~/lib/conversations/queries";

/**
 * Returns what the fields of a new supervisor start from: the harness and the model of the first
 * agent whose harness is one of `harnesses`, or empty ones. The effort starts unset.
 */
const startingBrain = (
  configuration: ConfigurationView,
  harnesses: ReadonlyArray<Harness>,
): SupervisorDraft => {
  const agent = configuration.agents.find(({ harness }) => harnesses.includes(harness));
  return { harness: agent?.harness ?? "", model: agent?.model ?? "" };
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
  readonly brain: BrainView;
  /** The action that opens the fields, which the caller focuses. */
  readonly change: ReactNode;
};

/**
 * The configured supervisor as the one row of a panel: its harness's mark and name, its model and
 * options, its status, and the action that changes it. A status that isn't ready has its reason
 * under the line.
 */
const ConfiguredSupervisor = ({ brain, change }: ConfiguredSupervisorProps) => {
  const runtime = useQuery(runtimeQuery());
  const status = useQuery({ ...conversationStatusQuery(), enabled: runtime.data === true });
  const { label, mark } = useHarnessShown()(brain.harness);
  const reason = status.data?.state === "ready" ? null : (status.data?.reason ?? null);
  return (
    <ItemGroup variant="panel">
      <Item variant="row" role="listitem">
        {mark !== null && (
          <ItemMedia>
            <BrandMarkIcon mark={mark} />
          </ItemMedia>
        )}
        {/* On a phone, the status goes under the name, so the model keeps its width. */}
        <ItemContent className="sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <ItemTitle>{label}</ItemTitle>
            <span className="font-mono text-xs wrap-anywhere text-muted-foreground">
              {modelLine(brain)}
            </span>
          </div>
          <SupervisorStatus
            ready={status.data === undefined ? undefined : status.data.state === "ready"}
            runtime={runtime.data}
          />
        </ItemContent>
        <ItemActions className="ml-auto">{change}</ItemActions>
        {(status.error !== null || reason !== null) && (
          <ItemFooter>
            <div className="flex w-full flex-col gap-2 pb-1">
              {status.error !== null && <ErrorAlert message={rejectionMessage(status.error)} />}
              {reason !== null && <p className="text-xs text-muted-foreground">{reason}</p>}
            </div>
          </ItemFooter>
        )}
      </Item>
    </ItemGroup>
  );
};

type SupervisorChoiceProps = {
  readonly configuration: ConfigurationView;
  readonly harnesses: ReadonlyArray<Harness>;
};

/** The configured supervisor with its status and its change action, or the fields that set it. */
const SupervisorChoice = ({ configuration, harnesses }: SupervisorChoiceProps) => {
  const [editing, setEditing] = useState(false);
  // The control that takes the focus once it can: the harness after Change, and Change after Cancel
  // or a save. The member can move to another field while the harness is disabled, and stays there.
  const pendingFocus = useRef<"harness" | "change" | null>(null);
  const focusWhenUsable = (target: "harness" | "change") => (node: HTMLElement | null) => {
    if (node === null || pendingFocus.current !== target) return;
    pendingFocus.current = null;
    if (document.activeElement === document.body) node.focus();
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
        initial={brainDraft(configured)}
        saved={close}
        cancel={close}
        harnessRef={focusWhenUsable("harness")}
      />
    );
  return (
    <ConfiguredSupervisor
      brain={configured}
      change={
        <IconAction
          ref={focusWhenUsable("change")}
          label={supervisorCopy.change}
          onClick={() => {
            pendingFocus.current = "harness";
            setEditing(true);
          }}
        >
          <PencilSimpleIcon aria-hidden="true" />
        </IconAction>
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
