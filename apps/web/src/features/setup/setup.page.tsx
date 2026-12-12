import { apiUrls } from "~/lib/client";
import { ProviderConnections } from "~/components/providers/connections";
import { CheckCircleIcon } from "@phosphor-icons/react";
import type { AccessProblem, AccessProblemEntry } from "@usine/api/github";
import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import { ErrorAlert } from "~/components/error-alert";
import { rejectionMessage } from "~/lib/api";
import { AppSetup } from "~/features/setup/components/app-setup";
import { IdentityChoice } from "~/features/setup/components/identity-choice";
import { PersonalCard } from "~/features/setup/components/personal-card";
import { SupervisorSetup } from "~/features/setup/components/supervisor";
import { AccessProblems } from "~/features/setup/components/access-problems";
import { ReplaceApp } from "~/features/setup/components/replace-app";
import { setupQuery, activateInstance } from "./queries";
import {
  steps,
  accessStep,
  accessWarnings,
  title as pageTitle,
  openingInstance,
  signInHelp,
  signIn as signInLabel,
  missingSignIn,
  pickRepositories,
  continueToInstance,
} from "./strings";

/** Whether installing the App, or an owner approving its installation, fixes every problem. */
const installs = (problems: ReadonlyArray<AccessProblemEntry>): boolean =>
  problems.every(
    ({ problem }) =>
      problem._tag === "AppNotInstalled" || problem._tag === "AppInstallationRequested",
  );

type SetupPageProps = { readonly error?: string | undefined };
export const SetupPage = ({ error }: SetupPageProps) => {
  const query = useSuspenseQuery(setupQuery());
  const state = query.data;
  const activate = useMutation({
    mutationFn: async (destination: string) => {
      await activateInstance();
      window.location.assign(destination);
    },
  });
  const failure = activate.error ?? query.error;
  const heading =
    state._tag === "NeedsInstallation" && !installs(state.problems)
      ? accessStep
      : steps[state._tag];
  const check = () => {
    void query.refetch();
  };
  /** Reads setup again after a save, which moves the page to the next step. */
  const reload = async () => {
    await query.refetch();
  };
  const replaceApp = (problem: AccessProblem) => (
    <ReplaceApp problem={problem} onReplaced={reload} />
  );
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
        {state._tag === "NoApp" && (
          <IdentityChoice
            personal={state.personal}
            replaced={state.replaced}
            checking={query.isFetching}
            onCheck={check}
            onSaved={reload}
          >
            <AppSetup
              owners={state.owners}
              repositories={state.repositories}
              recovering={false}
              onRestored={reload}
            />
          </IdentityChoice>
        )}
        {(state._tag === "PersonalReady" || state._tag === "PersonalUnavailable") && (
          <PersonalCard
            personal={state}
            checking={query.isFetching}
            onCheck={check}
            onSaved={reload}
          />
        )}
        {state._tag === "MissingKey" && (
          <>
            <ErrorAlert message={state.message} />
            <AppSetup
              owners={state.owners}
              repositories={state.repositories}
              recovering
              onRestored={reload}
            />
          </>
        )}
        {state._tag === "NeedsInstallation" && (
          <AccessProblems
            problems={state.problems}
            checking={query.isFetching}
            onCheck={check}
            extra={replaceApp}
          />
        )}
        {(state._tag === "Repositories" || state._tag === "Ready") && state.problems.length > 0 && (
          <section className="space-y-3" aria-labelledby="access-warnings-title">
            <h2 id="access-warnings-title" className="text-md font-semibold">
              {accessWarnings}
            </h2>
            <AccessProblems
              problems={state.problems}
              checking={query.isFetching}
              onCheck={check}
              extra={replaceApp}
            />
          </section>
        )}
        {state._tag === "Repositories" &&
          (state.signIn ? (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">{signInHelp}</p>
              {state.github ? (
                <Button
                  nativeButton={false}
                  render={<a href={apiUrls().authentication.github({ query: {} })} />}
                >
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
