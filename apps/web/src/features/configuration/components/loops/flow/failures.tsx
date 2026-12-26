import { WarningCircleIcon } from "@phosphor-icons/react";
import type { LoopName } from "@usine/core/loop";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import type { LabelDrafts, LanesDraft } from "~/features/configuration/lib/flow/label/drafts";
import type { DraftFailure } from "~/features/configuration/lib/flow/save";
import { flowCopy } from "~/features/configuration/strings";

const copy = flowCopy.label;

/** Returns why a save left a label or the lanes unsaved. */
const reason = (failure: DraftFailure): string => {
  switch (failure._tag) {
    case "Stale":
      return copy.conflict;
    case "Invalid":
      return failure.problems.length === 0
        ? failure.message
        : failure.problems.map(({ message }) => message).join(" ");
    case "Failed":
      return failure.message;
  }
};

type UnsavedAlertProps = {
  readonly children: ReactNode;
  /** The label of the button that drops the change. */
  readonly action: string;
  readonly drop: () => void;
  /** Whether a save runs, so that the button waits for it. */
  readonly saving: boolean;
};

const UnsavedAlert = ({ children, action, drop, saving }: UnsavedAlertProps) => (
  <div role="alert" className="flex items-start gap-1.5 text-sm text-destructive">
    <WarningCircleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
    <div className="flex min-w-0 flex-col items-start gap-2">
      <p className="wrap-anywhere">{children}</p>
      <Button variant="outline" size="sm" disabled={saving} onClick={drop}>
        {action}
      </Button>
    </div>
  </div>
);

type DeletedLoopsProps = {
  readonly loops: ReadonlyArray<LoopName>;
  readonly discard: (loop: LoopName) => void;
  readonly saving: boolean;
};

/** The loops with unsaved changes that another member deleted, which no node shows anymore. */
export const DeletedLoops = ({ loops, discard, saving }: DeletedLoopsProps) =>
  loops.map((loop) => (
    <UnsavedAlert
      key={loop}
      action={flowCopy.deleted.discard}
      drop={() => discard(loop)}
      saving={saving}
    >
      {flowCopy.deleted.message(loop)}
    </UnsavedAlert>
  ));

type DraftFailuresProps = {
  readonly labels: LabelDrafts;
  readonly lanes: LanesDraft | null;
  readonly reloadLabel: (key: string) => void;
  readonly reloadLanes: () => void;
  /** Whether a save runs, so that Reload waits for it. */
  readonly saving: boolean;
};

/**
 * The labels and the lanes that the last save left unsaved, each with the reason and a button that
 * reads the configuration again and drops the change.
 */
export const DraftFailures = ({
  labels,
  lanes,
  reloadLabel,
  reloadLanes,
  saving,
}: DraftFailuresProps) => {
  const failures = [
    ...[...labels].flatMap(([key, { base, value, failure }]) =>
      failure === null
        ? []
        : [
            {
              key,
              title: copy.notSaved((value ?? base)?.name ?? ""),
              failure,
              reload: () => reloadLabel(key),
              action: copy.reloadLabel,
            },
          ],
    ),
    ...(lanes === null || lanes.failure === null
      ? []
      : [
          {
            key: "lanes",
            title: copy.lanesNotSaved,
            failure: lanes.failure,
            reload: reloadLanes,
            action: copy.reloadLanes,
          },
        ]),
  ];
  return failures.map(({ key, title, failure, reload, action }) => (
    <UnsavedAlert key={key} action={action} drop={reload} saving={saving}>
      {title} {reason(failure)}
    </UnsavedAlert>
  ));
};
