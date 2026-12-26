import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router";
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
import { flowCopy } from "~/features/configuration/strings";

const copy = flowCopy.leave;

type LeaveGuardProps = {
  /** Whether the page has changes that leaving would drop. */
  readonly unsaved: boolean;
  /** Returns whether a navigation drops them. */
  readonly drops: ShouldBlockFn;
};

/**
 * Asks before a navigation that drops unsaved changes. The browser asks in its own words before it
 * closes or reloads the tab.
 */
export const LeaveGuard = ({ unsaved, drops }: LeaveGuardProps) => {
  const blocker = useBlocker({
    shouldBlockFn: (navigation) => unsaved && drops(navigation),
    enableBeforeUnload: unsaved,
    withResolver: true,
  });
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{copy.stay}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => blocker.proceed?.()}>
            {copy.discard}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
