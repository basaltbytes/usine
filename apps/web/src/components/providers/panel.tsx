import type { ProviderLoginView } from "@usine/gateway/credentials";
import type { ReactNode } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  cancelLogin,
  cancelled,
  codeLabel,
  opening,
  pending,
  starting,
  submitCode,
  working,
} from "./strings";

type ProviderPanelProps = {
  /** Prefixes the IDs of the panel's fields: the destination and the provider. */
  readonly id: string;
  /** The sign-in in progress or just ended, if any. */
  readonly login: ProviderLoginView | undefined;
  /** Whether the sign-in takes a code that the user pastes. */
  readonly pastesCode: boolean;
  readonly code: string;
  readonly onCode: (code: string) => void;
  readonly submitCode: () => void;
  readonly cancel: () => void;
  readonly busy: boolean;
  /** The failure of the row's last action, or `null`. */
  readonly failure: string | null;
  /** The API key form while it is open. */
  readonly keyForm: ReactNode;
};

/** Whether `ProviderPanel` has anything to show for these values. */
export const providerPanelShown = ({
  login,
  failure,
  keyForm,
}: Pick<ProviderPanelProps, "login" | "failure" | "keyForm">) =>
  login !== undefined || failure !== null || (keyForm !== null && keyForm !== undefined);

/**
 * What opens under a provider's row: the sign-in in progress, that it was cancelled or failed, the
 * API key form, and the failure of the row's last action.
 */
export const ProviderPanel = ({
  id,
  login,
  pastesCode,
  code,
  onCode,
  submitCode: submit,
  cancel,
  busy,
  failure,
  keyForm,
}: ProviderPanelProps) => {
  const state = login?.state;
  const waiting = state?.status === "starting" || state?.status === "authorizing";
  return (
    <div className="flex w-full flex-col gap-3 pb-1">
      {state?.status === "starting" && (
        <p role="status" className="text-muted-foreground">
          {starting}
        </p>
      )}
      {state?.status === "authorizing" && (
        <div className="space-y-3">
          <Button
            nativeButton={false}
            variant="outline"
            render={<a href={state.url} target="_blank" rel="noreferrer" />}
          >
            {opening}
          </Button>
          {state.code !== null && <p className="font-mono text-md select-all">{state.code}</p>}
          {pastesCode ? (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <Label htmlFor={`${id}-code`}>{codeLabel}</Label>
              <Input
                id={`${id}-code`}
                type="password"
                autoComplete="off"
                value={code}
                onChange={(event) => onCode(event.target.value)}
                required
              />
              <Button type="submit" disabled={busy}>
                {busy ? working : submitCode}
              </Button>
            </form>
          ) : (
            <p role="status" className="text-muted-foreground">
              {pending}
            </p>
          )}
        </div>
      )}
      {waiting && (
        <Button className="w-fit" variant="ghost" disabled={busy} onClick={cancel}>
          {cancelLogin}
        </Button>
      )}
      {state?.status === "failed" && <ErrorAlert message={state.message} />}
      {state?.status === "cancelled" && (
        <p role="status" className="text-xs text-muted-foreground">
          {cancelled}
        </p>
      )}
      {!waiting && keyForm}
      {failure !== null && <ErrorAlert message={failure} />}
    </div>
  );
};
