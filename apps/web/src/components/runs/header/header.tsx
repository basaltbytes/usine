import type { NavigationView } from "@usine/api/overview";
import type { RunDetailView } from "@usine/api/run";
import type { RunId } from "@usine/core/run";
import { type ReactNode, useRef, useState } from "react";
import { usePageCommands } from "~/components/command-palette/context";
import { ActionButton } from "~/components/display/action-button";
import { ErrorAlert } from "~/components/error-alert";
import { RefreshWarnings } from "~/components/refresh/status";
import { placeActions, RunButtons } from "~/components/runs/header/buttons";
import { RunFacts } from "~/components/runs/header/facts";
import { RunMenu, type RunMenuState } from "~/components/runs/header/menu";
import { RunTitle } from "~/components/runs/header/title";
import type { EditIntent } from "~/components/runs/intervention/edit-and-retry";
import { PersonalTokenLine } from "~/components/runs/personal-token";
import { useIsMobile } from "~/hooks/use-mobile";
import { useHeaderActions } from "~/hooks/runs/header-actions";
import { useReconnection } from "~/hooks/runs/reconnection";
import { useCallOperation } from "~/hooks/use-call-operation";
import { useHarnessLabel } from "~/lib/configuration/capabilities";
import { runHeaderFacts } from "~/lib/runs/header";
import { actionLabel, type RunAction } from "~/lib/runs/intervention/action-plan";
import {
  agentChangedLine,
  retryDescription,
  runActionLabel,
  runAgainBlocked,
} from "~/lib/runs/strings";
import { cn } from "~/lib/utils";

type RunHeaderProps = {
  readonly detail: RunDetailView;
  readonly overview: NavigationView | undefined;
  readonly placement: "page" | "drawer";
  /** Whether the title and state get the drawer-to-page view transition names; only one visible header can have them. */
  readonly shared: boolean;
  /** Opens the task and Agent editor for a retry or a run again. */
  readonly onEdit: (intent: EditIntent) => void;
  /** Opens the Run that Run again created. */
  readonly openRun: (runId: RunId) => void;
  /** Shows the document of the event that opened the Run. */
  readonly showTrigger: () => void;
  /** The drawer's Open run page and Close buttons. */
  readonly windowControls?: ReactNode;
};

/**
 * Renders a Run's header, on its page and in its drawer: the item that the Run works on, or its
 * loop, with its actions and its menu; then what the Run does, why, where, and with which model.
 */
export const RunHeader = ({
  detail,
  overview,
  placement,
  shared,
  onEdit,
  openRun,
  showTrigger,
  windowControls,
}: RunHeaderProps) => {
  const { run } = detail;
  const page = placement === "page";
  const harnessLabel = useHarnessLabel();
  const facts = runHeaderFacts(detail, overview, useReconnection(run) !== null, harnessLabel);
  const { plan, operations, select, cancel, busy, progress, refusal, cycleBlocked, errors } =
    useHeaderActions({ detail, onEdit, openRun });
  const call = useCallOperation();
  const [menu, setMenu] = useState<RunMenuState>({ open: false, asking: false });
  const menuTrigger = useRef<HTMLButtonElement>(null);
  usePageCommands(
    busy || (menu.open && menu.asking)
      ? []
      : [
          ...[plan.primary, plan.secondary, ...plan.more].flatMap((action) =>
            action === null
              ? []
              : [{ label: `${actionLabel(action)} · ${run.id}`, run: () => select(action) }],
          ),
          ...(plan.cancelable
            ? [
                {
                  label: `${runActionLabel.cancel} · ${run.id}`,
                  run: () => {
                    // The menu takes the focus a few frames after it opens. Until then, Escape on
                    // its button closes the menu; anywhere else in the drawer, it closes the drawer.
                    menuTrigger.current?.focus();
                    setMenu({ open: true, asking: true });
                  },
                },
              ]
            : []),
        ],
  );
  const describe = (action: RunAction): string | undefined => {
    if (action._tag === "Retry") return retryDescription(run.agentBrain, harnessLabel);
    return action._tag === "RetryCurrentAgent" ? agentChangedLine(run.agent) : undefined;
  };
  const inButton = facts.phase === "ci" || facts.phase === "succeeded";
  const placed = placeActions(plan, placement, inButton ? facts.pullRequest : null);
  const hasButtons = placed.buttons.length > 0 || placed.pullRequest !== null;
  // The drawer and a phone have no room for the buttons beside the title.
  const buttonsUnder = useIsMobile() || !page;
  const hasButtonRow = hasButtons || refusal !== undefined;
  const buttons =
    refusal !== undefined && !hasButtons ? (
      <p className="text-xs text-muted-foreground">{refusal}</p>
    ) : (
      <RunButtons
        placed={placed}
        primary={plan.primary}
        size={page ? "default" : "sm"}
        busy={busy}
        select={select}
        describe={describe}
      />
    );
  return (
    <header
      data-slot="run-header"
      className={cn(
        "flex flex-col gap-2",
        page ? "border-b px-4 pt-4 pb-3.5 md:px-6" : "px-4 py-3",
      )}
    >
      <div className="flex items-start gap-4">
        <RunTitle
          facts={facts}
          dialog={!page}
          {...(shared ? { style: { viewTransitionName: "run-title" } } : {})}
        />
        <div role="group" aria-label="Run actions" className="flex shrink-0 items-center gap-1.5">
          {!buttonsUnder && hasButtonRow && buttons}
          <RunMenu
            trigger={menuTrigger}
            id={run.id}
            actions={placed.menu}
            item={facts.item}
            pullRequest={facts.pullRequest}
            cancelable={plan.cancelable}
            size={page ? "icon" : "icon-sm"}
            busy={busy}
            state={menu}
            setState={setMenu}
            select={select}
            describe={describe}
            cancel={cancel}
          />
          {windowControls}
        </div>
      </div>
      <RunFacts
        detail={detail}
        facts={facts}
        placement={placement}
        progress={progress}
        pullRequest={inButton ? null : facts.pullRequest}
        shared={shared}
        showTrigger={showTrigger}
      />
      {buttonsUnder && hasButtonRow && (
        <div className="flex flex-wrap items-center gap-1.5">{buttons}</div>
      )}
      {operations.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {operations.map((action) => (
            <ActionButton
              key={action.label}
              action={action}
              variant="outline"
              size={page ? "default" : "sm"}
              call={call}
              command={run.id}
            />
          ))}
        </div>
      )}
      <RefreshWarnings />
      <PersonalTokenLine token={detail.personalToken} />
      {cycleBlocked && (
        <p role="status" className="text-xs text-ink-wait">
          {runAgainBlocked}
        </p>
      )}
      {errors.map((message) => (
        <ErrorAlert key={message} message={message} />
      ))}
    </header>
  );
};
