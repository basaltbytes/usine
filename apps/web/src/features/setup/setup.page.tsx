import { ProviderConnections } from "~/components/providers/connections";
import { CheckCircleIcon } from "@phosphor-icons/react";
import type { AccessProblem } from "@usine/github/diagnosis";
import { useIsMutating, useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { Label } from "~/components/ui/label";
import { ErrorAlert } from "~/components/error-alert";
import { Acknowledged, authRequest } from "~/lib/auth";
import { rejectionMessage } from "~/lib/api";
import { AppForm } from "~/features/setup/components/app-form";
import { SupervisorSetup } from "~/features/setup/components/supervisor";
import { suggestedOrganization } from "~/features/setup/utils/organization";
import { AccessProblems } from "~/features/setup/components/access-problems";
import { manifestMutationKey, setupQuery, activateInstance } from "./queries";
import {
  steps,
  accessStep,
  accessWarnings,
  title as pageTitle,
  openingInstance,
  restoreTitle,
  restoreHelp,
  credentialsLabel,
  saving,
  restore as restoreLabel,
  signInHelp,
  signIn as signInLabel,
  missingSignIn,
  pickRepositories,
  continueToInstance,
} from "./strings";

/** Whether installing the App, or an owner approving its installation, fixes every problem. */
const installs = (problems: ReadonlyArray<AccessProblem>): boolean =>
  problems.every(({ _tag }) => _tag === "AppNotInstalled" || _tag === "AppInstallationRequested");

type SetupPageProps = { readonly error?: string | undefined };
export const SetupPage = ({ error }: SetupPageProps) => {
  const query = useSuspenseQuery(setupQuery());
  const state = query.data;
  const [credentials, setCredentials] = useState("");
  const creating = useIsMutating({ mutationKey: manifestMutationKey }) > 0;
  const save = useMutation({
    mutationFn: () =>
      authRequest("/api/setup/restore", Acknowledged, { method: "POST", body: { credentials } }),
    onSuccess: async () => {
      setCredentials("");
      await query.refetch();
    },
  });
  const activate = useMutation({
    mutationFn: async (destination: string) => {
      await activateInstance();
      window.location.assign(destination);
    },
  });
  const failure = save.error ?? activate.error ?? query.error;
  const heading =
    state._tag === "NeedsInstallation" && !installs(state.problems)
      ? accessStep
      : steps[state._tag];
  const check = () => {
    void query.refetch();
  };
  return (
    <main data-slot="setup" className="min-h-svh bg-background px-6 py-12 sm:py-20">
      <section className="mx-auto w-full max-w-lg space-y-8" aria-labelledby="setup-title">
        <h1 id="setup-title" className="text-xl font-semibold">
          {pageTitle}
        </h1>
        <div className="space-y-2">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            {state._tag === "Ready" && (
              <CheckCircleIcon
                aria-hidden="true"
                weight="fill"
                className="size-5 shrink-0 text-run-succeeded"
              />
            )}
            {heading.title}
          </h2>
          <p className="text-sm text-muted-foreground">{heading.description}</p>
        </div>
        {error !== undefined && <ErrorAlert message={error} />}
        {failure !== null && <ErrorAlert message={rejectionMessage(failure)} />}
        {state._tag === "MissingKey" && <ErrorAlert message={state.message} />}
        {(state._tag === "NoApp" || state._tag === "MissingKey") && (
          <>
            <AppForm
              key={suggestedOrganization(state.owners)}
              owners={state.owners}
              repositories={state.repositories}
              disabled={save.isPending}
            />
            <details className="space-y-4 border-t pt-5" open={state._tag === "MissingKey"}>
              <summary className="cursor-pointer text-md font-medium">{restoreTitle}</summary>
              <p className="text-sm text-muted-foreground">{restoreHelp}</p>
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  save.mutate();
                }}
              >
                <Label htmlFor="app-credentials">{credentialsLabel}</Label>
                <Textarea
                  id="app-credentials"
                  value={credentials}
                  onChange={(event) => setCredentials(event.target.value)}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  rows={7}
                />
                <Button type="submit" disabled={save.isPending || creating}>
                  {save.isPending ? saving : restoreLabel}
                </Button>
              </form>
            </details>
          </>
        )}
        {state._tag === "NeedsInstallation" && (
          <AccessProblems problems={state.problems} checking={query.isFetching} onCheck={check} />
        )}
        {(state._tag === "Repositories" || state._tag === "Ready") && state.problems.length > 0 && (
          <section className="space-y-3" aria-labelledby="access-warnings-title">
            <h2 id="access-warnings-title" className="text-md font-semibold">
              {accessWarnings}
            </h2>
            <AccessProblems problems={state.problems} checking={query.isFetching} onCheck={check} />
          </section>
        )}
        {state._tag === "Repositories" &&
          (state.signIn ? (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">{signInHelp}</p>
              {state.github ? (
                <Button nativeButton={false} render={<a href="/api/auth/github" />}>
                  {signInLabel}
                </Button>
              ) : (
                <ErrorAlert message={missingSignIn} />
              )}
            </div>
          ) : (
            <Button
              disabled={activate.isPending}
              onClick={() => activate.mutate("/configuration/settings")}
            >
              {activate.isPending ? openingInstance : pickRepositories}
            </Button>
          ))}
        {(state._tag === "Ready" || (state._tag === "Repositories" && !state.signIn)) && (
          <>
            <ProviderConnections />
            <SupervisorSetup />
          </>
        )}
        {state._tag === "Ready" && (
          <Button disabled={activate.isPending} onClick={() => activate.mutate("/")}>
            {activate.isPending ? openingInstance : continueToInstance}
          </Button>
        )}
      </section>
    </main>
  );
};
