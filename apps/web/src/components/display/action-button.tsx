import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { refusal } from "@usine/core/can";
import type { Action, OpenAction, OperationAction } from "@usine/core/display";
import { plainText } from "@usine/core/message";
import { useId, useState } from "react";
import { ButtonAnchor } from "~/components/button-link";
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
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import type { CallOperation } from "~/hooks/use-call-operation";
import { rejectionMessage } from "~/lib/api";
import {
  confirmOperationDescription,
  confirmOperationTitle,
  keepOperationLabel,
  opensInNewTab,
} from "~/lib/display/strings";

type ActionVariant = "default" | "ghost" | "outline";

type OpenButtonProps = {
  readonly action: OpenAction;
  readonly variant: ActionVariant;
};

/** A link that looks like a button and opens the action's address in a new tab. */
export const OpenButton = ({ action, variant }: OpenButtonProps) => (
  <ButtonAnchor variant={variant} href={action.url.href} target="_blank" rel="noreferrer">
    {action.label}
    <ArrowSquareOutIcon aria-hidden="true" />
    <span className="sr-only">{opensInNewTab}</span>
  </ButtonAnchor>
);

type OperationButtonProps = {
  readonly action: OperationAction;
  readonly variant: ActionVariant;
  readonly call: CallOperation;
};

/**
 * A button that calls the action's operation with its parameters and repository, after the person
 * confirms when the action asks to. It is disabled, with the reason's sentence beside it, when the
 * member may not call the operation, and from the click until the answer.
 */
const OperationButton = ({ action, variant, call }: OperationButtonProps) => {
  const reasonId = useId();
  const [confirming, setConfirming] = useState(false);
  const mutation = useMutation({
    mutationFn: () =>
      call({
        operation: action.operation,
        parameters: action.parameters,
        repository: action.repository,
      }),
  });
  const refused = refusal(action.can);
  // The reason's sentence is Markdown; a line beside a button shows it as plain text.
  const reason = refused === undefined ? undefined : plainText(refused);
  const start = () => (action.confirm ? setConfirming(true) : mutation.mutate());
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <Button
        variant={variant}
        disabled={reason !== undefined || mutation.isPending}
        aria-describedby={reason === undefined ? undefined : reasonId}
        onClick={start}
      >
        {mutation.isPending && <Spinner aria-hidden="true" />}
        {action.label}
      </Button>
      {reason !== undefined && (
        <span id={reasonId} className="text-xs text-muted-foreground">
          {reason}
        </span>
      )}
      {mutation.isError && (
        <span role="alert" className="text-xs text-destructive wrap-anywhere">
          {rejectionMessage(mutation.error)}
        </span>
      )}
      {action.confirm && (
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirmOperationTitle(action.label)}</AlertDialogTitle>
              <AlertDialogDescription>{confirmOperationDescription}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{keepOperationLabel}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  setConfirming(false);
                  mutation.mutate();
                }}
              >
                {action.label}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </span>
  );
};

type ActionButtonProps = {
  readonly action: Action;
  readonly variant: ActionVariant;
  /** Calls the operation of an `OperationAction`. */
  readonly call: CallOperation;
};

/** Draws either form of action from its block alone, with no code for any particular one. */
export const ActionButton = ({ action, variant, call }: ActionButtonProps) =>
  action._tag === "Open" ? (
    <OpenButton action={action} variant={variant} />
  ) : (
    <OperationButton action={action} variant={variant} call={call} />
  );
