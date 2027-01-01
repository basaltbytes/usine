import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { refusal } from "@usine/core/can";
import type { Action, OpenAction, OperationAction } from "@usine/core/display";
import { plainText } from "@usine/core/message";
import { useId, useState } from "react";
import { ButtonAnchor } from "~/components/button-link";
import { CommandButton } from "~/components/command-palette/button";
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
import { operationCallKey, operationRun, usePendingRunAction } from "~/hooks/runs/actions";
import type { CallOperation, OperationCall } from "~/hooks/use-call-operation";
import { rejectionMessage } from "~/lib/api";
import {
  confirmOperationDescription,
  confirmOperationTitle,
  keepOperationLabel,
  opensInNewTab,
} from "~/lib/display/strings";

export type ActionVariant = "default" | "ghost" | "outline";
type ActionSize = "default" | "sm" | "xs";

type OpenButtonProps = {
  readonly action: OpenAction;
  readonly variant: ActionVariant;
  readonly size?: ActionSize | undefined;
};

/** A link that looks like a button and opens the action's address in a new tab. */
export const OpenButton = ({ action, variant, size }: OpenButtonProps) => (
  <ButtonAnchor
    variant={variant}
    size={size}
    href={action.url.href}
    target="_blank"
    rel="noreferrer"
  >
    {action.label}
    <ArrowSquareOutIcon aria-hidden="true" />
    <span className="sr-only">{opensInNewTab}</span>
  </ButtonAnchor>
);

type OperationButtonProps = {
  readonly action: OperationAction;
  readonly variant: ActionVariant;
  readonly size?: ActionSize | undefined;
  readonly call: CallOperation;
  readonly command?: string | undefined;
};

/**
 * A button that calls the action's operation with its parameters and repository, after the person
 * confirms when the action asks to. It is disabled, with the reason's sentence beside it, when the
 * member may not call the operation, and from the click until `call` resolves. An operation whose
 * parameters name a Run is that Run's pending action meanwhile, and its button is disabled while
 * any screen sends an action on the Run.
 */
const OperationButton = ({ action, variant, size, call, command }: OperationButtonProps) => {
  const reasonId = useId();
  const [confirming, setConfirming] = useState(false);
  const mutation = useMutation({
    mutationKey: operationCallKey,
    mutationFn: (sent: OperationCall) => call(sent),
  });
  const runBusy = usePendingRunAction(operationRun(action.parameters)) !== undefined;
  const send = () =>
    mutation.mutate({
      operation: action.operation,
      parameters: action.parameters,
      repository: action.repository,
    });
  const refused = refusal(action.can);
  // The reason's sentence is Markdown; a line beside a button shows it as plain text.
  const reason = refused === undefined ? undefined : plainText(refused);
  const start = () => (action.confirm ? setConfirming(true) : send());
  const button = {
    variant,
    size,
    disabled: reason !== undefined || mutation.isPending || runBusy,
    "aria-describedby": reason === undefined ? undefined : reasonId,
    onClick: start,
    children: (
      <>
        {mutation.isPending && <Spinner aria-hidden="true" />}
        {action.label}
      </>
    ),
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      {command === undefined ? (
        <Button {...button} />
      ) : (
        <CommandButton command={`${action.label} · ${command}`} {...button} />
      )}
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
                  send();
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
  readonly size?: ActionSize | undefined;
  /** Calls the operation of an `OperationAction`. */
  readonly call: CallOperation;
  /**
   * What the command palette names after the label of an `OperationAction`, such as the object it
   * acts on, to offer the button there while it is enabled; no command when undefined.
   */
  readonly command?: string | undefined;
};

/** Draws either form of action from its block alone, with no code for any particular one. */
export const ActionButton = ({ action, variant, size, call, command }: ActionButtonProps) =>
  action._tag === "Open" ? (
    <OpenButton action={action} variant={variant} size={size} />
  ) : (
    <OperationButton action={action} variant={variant} size={size} call={call} command={command} />
  );
