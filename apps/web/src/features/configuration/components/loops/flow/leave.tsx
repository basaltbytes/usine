import { useBlocker } from "@tanstack/react-router";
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

/** The route of the Loops page, which the Flow view is on. */
const loopsRoute = "/projects/$project/loops/";

type LeaveGuardProps = {
  /** Whether the Flow view has drafts that leaving would drop. */
  readonly unsaved: boolean;
};

/**
 * Asks before a navigation that drops the Flow view's drafts: another page, the List view, or
 * another project. The browser asks in its own words before it closes or reloads the tab. A
 * navigation that stays on the view, such as one that opens a run, isn't stopped.
 */
export const LeaveGuard = ({ unsaved }: LeaveGuardProps) => {
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => {
      if (!unsaved) return false;
      if (current.routeId !== loopsRoute || next.routeId !== loopsRoute) return true;
      return (
        current.search.view !== next.search.view || current.params.project !== next.params.project
      );
    },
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
