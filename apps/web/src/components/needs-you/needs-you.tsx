import { BackgroundWaitAsk } from "./background-wait-ask";
import { WorkerQuotaAsk } from "./worker-quota-ask";
import { OpenWorker } from "./open-worker";
import { useShowsView } from "~/hooks/use-web-pages";
import { itemName } from "~/components/item/mark";
import { usePageCommands } from "~/components/command-palette/context";
import { Link } from "@tanstack/react-router";
import { DismissNeed } from "./dismiss";
import type { ApprovalNeed, NeedView } from "@usine/api/needs";
import { type ReactNode, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { Button } from "~/components/ui/button";
import { NoticeActions } from "~/components/display/notice-actions";
import { itemIdentity, useOverview } from "~/components/item/identity";
import { useOpenRun } from "~/hooks/use-open-run";
import {
  openConversationLabel,
  needKindLabel,
  needSettingsLabel,
  workerAttemptLabel,
} from "~/lib/needs-you/strings";
import { runActionLabel, runActionProgress } from "~/lib/runs/strings";
import { isRunOperationRejected, usePendingRunAction, useRunAction } from "~/hooks/runs/actions";
import { CycleBudgetAsk } from "~/components/needs-you/cycle-budget-ask";
import { RunFailureAsk } from "~/components/needs-you/run-failure-ask";
import { NeedItem } from "~/components/needs-you/need-item";
import { UnconfiguredWorkerAsk } from "~/components/needs-you/unconfigured-worker-ask";
import { GitHubAccessAsk } from "~/components/needs-you/github-access-ask";
import { GitHubTokenAsk } from "~/components/needs-you/github-token-ask";
import { SourceFailureAsk } from "~/components/needs-you/source-failure-ask";
import { NoticeNeed } from "~/components/needs-you/notice-need";

type ApprovalAskProps = {
  readonly need: ApprovalNeed;
  readonly dismiss: ReactNode;
};

/**
 * Draws the buttons of the need's notice, such as Approve, and offers to cancel the Run from the
 * row menu. Disables the cancel while any screen sends an action on the Run. If the server rejects
 * the cancel because the Run changed state, shows no error.
 */
const ApprovalAsk = ({ need, dismiss }: ApprovalAskProps) => {
  const openRun = useOpenRun();
  const action = useRunAction();
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const sent = usePendingRunAction(need.runId);
  const overview = useOverview();
  const origin = need.item === null ? undefined : itemIdentity(overview, need.item).origin;
  const subject =
    origin === undefined ? (need.source?.label ?? need.runId.slice(0, 8)) : itemName(origin);
  const context = `${need.repository} · ${subject} · ${need.loop}`;
  usePageCommands(
    sent !== undefined || confirmingCancel || !need.can.cancel.allowed
      ? []
      : [{ label: `${runActionLabel.cancel} · ${context}`, run: () => setConfirmingCancel(true) }],
  );
  return (
    <>
      <NeedItem
        need={need}
        item={origin}
        dismiss={dismiss}
        open={() => openRun(need.runId)}
        error={
          action.error === null || isRunOperationRejected(action.error)
            ? null
            : action.error.message
        }
        actions={
          need.notice.actions.some(({ _tag }) => _tag === "Operation") ? (
            <NoticeActions
              notice={need.notice}
              variant="default"
              command={context}
              operationsOnly
            />
          ) : undefined
        }
        menu={
          need.can.cancel.allowed && (
            <DropdownMenuItem
              variant="destructive"
              disabled={sent !== undefined}
              onClick={() => setConfirmingCancel(true)}
            >
              {sent === "cancel" ? runActionProgress.cancel : runActionLabel.cancel}
            </DropdownMenuItem>
          )
        }
      />
      <AlertDialog open={confirmingCancel} onOpenChange={setConfirmingCancel}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel {need.loop}?</AlertDialogTitle>
            <AlertDialogDescription>
              The run on {need.repository} never starts.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{runActionLabel.keepRunning}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmingCancel(false);
                action.mutate({ runId: need.runId, request: { action: "cancel" } });
              }}
            >
              {runActionLabel.confirmCancel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

type NeedEntryProps = {
  readonly need: NeedView;
};

const NeedEntry = ({ need }: NeedEntryProps) => {
  const openRun = useOpenRun();
  const configuration = useShowsView("configuration");
  // `undefined` hides the menu of a row that has no other entry in it.
  const dismiss = need.can.dismissNeed.allowed ? (
    <DismissNeed need={need} action="dismissNeed" />
  ) : undefined;
  switch (need._tag) {
    case "GitHubAccessNeed":
    case "GitHubAccessCheckFailedNeed":
      return <GitHubAccessAsk need={need} dismiss={dismiss} />;
    case "GitHubTokenNeed":
      return <GitHubTokenAsk need={need} dismiss={dismiss} />;
    case "SourceFailureNeed":
      return <SourceFailureAsk need={need} dismiss={dismiss} />;
    case "PermissionRequestNeed":
      return (
        <NeedItem
          need={need}
          dismiss={dismiss}
          actions={
            <Button
              variant="ghost"
              nativeButton={false}
              render={<Link to="/conversations" search={{ conversation: need.conversation }} />}
            >
              {openConversationLabel}
            </Button>
          }
        />
      );
    case "UpgradeDrainNeed":
      return (
        <NeedItem
          need={need}
          dismiss={dismiss}
          actions={
            configuration ? (
              <Button
                variant="ghost"
                nativeButton={false}
                render={<Link to="/configuration/settings" />}
              >
                {needSettingsLabel}
              </Button>
            ) : undefined
          }
        />
      );
    case "BackgroundWaitNeed":
      return <BackgroundWaitAsk need={need} dismiss={dismiss} />;
    case "ApprovalNeed":
      return <ApprovalAsk need={need} dismiss={dismiss} />;
    case "CycleBudgetNeed":
      return <CycleBudgetAsk need={need} dismiss={dismiss} />;
    case "RunFailureNeed":
      return <RunFailureAsk need={need} dismiss={dismiss} />;
    case "WorkerQuotaNeed":
      return <WorkerQuotaAsk need={need} dismiss={dismiss} />;
    case "WorkerGatewayNeed":
    case "WorkerPausedNeed":
    case "WorkerPreflightNeed":
      return (
        <NeedItem need={need} dismiss={dismiss} actions={<OpenWorker worker={need.worker} />} />
      );
    case "UnconfiguredWorkerNeed":
      return <UnconfiguredWorkerAsk need={need} dismiss={dismiss} />;
    case "UnresponsiveWorkerNeed":
      return (
        <NeedItem
          need={need}
          dismiss={dismiss}
          actions={<OpenWorker worker={need.worker} />}
          menu={need.attempts.map((attempt) => (
            <DropdownMenuItem key={attempt.attemptId} onClick={() => openRun(attempt.runId)}>
              {workerAttemptLabel(attempt)}
            </DropdownMenuItem>
          ))}
        />
      );
    default:
      return <NoticeNeed need={need} dismiss={dismiss} />;
  }
};

type NeedsYouProps = {
  readonly needs: ReadonlyArray<NeedView>;
};

export const NeedsYou = ({ needs }: NeedsYouProps) => {
  const groups = new Map<NeedView["_tag"], Array<NeedView>>();
  for (const need of needs) {
    const entries = groups.get(need._tag);
    if (entries === undefined) groups.set(need._tag, [need]);
    else entries.push(need);
  }
  return (
    <div className="space-y-4">
      {[...groups].map(([kind, entries]) => (
        <section key={kind} aria-label={`${needKindLabel[kind]} (${entries.length})`}>
          <h3 className="flex items-baseline gap-2 px-3 py-2 text-xs font-medium text-foreground dark:text-needs-you">
            {needKindLabel[kind]}
            <span className="tabular-nums">{entries.length}</span>
          </h3>
          <ul className="divide-y divide-border">
            {entries.map((need) => (
              <NeedEntry key={need.id} need={need} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
};
