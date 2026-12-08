import { useMutation, useQuery } from "@tanstack/react-query";
import type { AccessProblem } from "@usine/github/diagnosis";
import { useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { replaceApp, runtimeQuery } from "~/features/setup/queries";
import { replaceAppCopy } from "~/features/setup/strings";
import { rejectionMessage } from "~/lib/api";

/** The App that creating another App replaces, and what to do with it afterwards. */
const replacedApp = (problem: AccessProblem) => {
  switch (problem._tag) {
    case "AppOwnedByOtherAccount":
      return { name: problem.app.slug, after: replaceAppCopy.deleteOld(problem.app.slug) };
    case "AppCredentialsRejected": {
      const name = replaceAppCopy.appNumber(problem.appId);
      return { name, after: replaceAppCopy.keepRejected(name) };
    }
    default:
      return null;
  }
};

type ReplaceAppProps = {
  readonly problem: AccessProblem;
  /** Reads setup again once the credentials are set aside. */
  readonly onReplaced: () => Promise<void>;
};

/**
 * Offers to create another App for a problem that a new App fixes, in setup mode only. After a
 * confirmation, moves the saved App credentials to a backup file; setup then offers a new App.
 */
export const ReplaceApp = ({ problem, onReplaced }: ReplaceAppProps) => {
  const [open, setOpen] = useState(false);
  const runtime = useQuery(runtimeQuery());
  const replace = useMutation({
    mutationFn: replaceApp,
    onSuccess: async () => {
      setOpen(false);
      await onReplaced();
    },
  });
  const app = replacedApp(problem);
  // The running instance uses the App; usine replace-github-app replaces it once stopped.
  if (app === null || runtime.data !== false) return null;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next) replace.reset();
        setOpen(next);
      }}
    >
      <AlertDialogTrigger render={<Button variant="outline" disabled={replace.isPending} />}>
        {replace.isPending ? replaceAppCopy.replacing : replaceAppCopy.action}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{replaceAppCopy.title}</AlertDialogTitle>
          <AlertDialogDescription>
            {replaceAppCopy.description(app.name)} {app.after}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {replace.error !== null && <ErrorAlert message={rejectionMessage(replace.error)} />}
        <AlertDialogFooter>
          <AlertDialogCancel>{replaceAppCopy.cancel}</AlertDialogCancel>
          <AlertDialogAction disabled={replace.isPending} onClick={() => replace.mutate()}>
            {replace.isPending ? replaceAppCopy.replacing : replaceAppCopy.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
