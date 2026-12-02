import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  ProviderLoginView as ProviderLoginViewSchema,
  type ProviderConnection,
  type ProviderLoginView,
} from "@usine/gateway/credentials";
import type { BrandMark } from "@usine/core/agent/mark";
import { BrandMarkIcon } from "~/components/brand-mark";
import { StatusNote } from "~/components/status-note";
import { CommandButton } from "~/components/command-palette/button";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ErrorAlert } from "~/components/error-alert";
import { Acknowledged, authRequest } from "~/lib/auth";
import { rejectionMessage } from "~/lib/api";
import { providersQuery } from "~/lib/providers/queries";
import { timestampLabel } from "~/lib/strings";
import {
  cancelLogin,
  cancelled,
  codeLabel,
  connect,
  connected,
  disconnect,
  disconnected,
  expires,
  keyKind,
  keyLabel,
  lastRefresh,
  noRefresh,
  opening,
  pending,
  providerName,
  replace,
  saveKey,
  starting,
  submitCode,
  subscriptionKind,
  tokenExpiryUnknown,
  tokenReplacementHelp,
  unknownTime,
  apiKeyChoice,
  working,
} from "./strings";

type RowHeadingProps = {
  readonly name: string;
  readonly mark: BrandMark | null;
};

/** Renders a row's provider name, after the provider's mark if it has one. */
const RowHeading = ({ name, mark }: RowHeadingProps) => (
  <h3 className="flex items-center gap-2 font-medium">
    {mark !== null && <BrandMarkIcon mark={mark} />}
    {name}
  </h3>
);

export const ProviderUnavailableRow = ({
  name,
  mark,
  message,
}: {
  readonly name: string;
  readonly mark: BrandMark | null;
  readonly message: string;
}) => (
  <section className="flex flex-col gap-1 border-t py-4" aria-label={name}>
    <RowHeading name={name} mark={mark} />
    <p className="text-xs text-muted-foreground" role="status">
      {message}
    </p>
  </section>
);

type ProviderConnectionRowProps = {
  readonly target: string;
  readonly connection: ProviderConnection;
  readonly login: ProviderLoginView | undefined;
};
export const ProviderConnectionRow = ({
  target,
  connection,
  login,
}: ProviderConnectionRowProps) => {
  const queries = useQueryClient();
  const [key, setKey] = useState("");
  const [code, setCode] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const name = providerName(connection);
  const { provider } = connection;
  const signIn = connection.accepts.login;
  const action = useMutation({
    gcTime: 0,
    mutationFn: ({
      path,
      method,
      body,
    }: {
      path: string;
      method: string;
      body?: Record<string, string>;
    }) =>
      body === undefined
        ? authRequest(path, Acknowledged, { method })
        : authRequest(path, Acknowledged, { method, body }),
    onMutate: () => setActionError(null),
    onError: (error) => setActionError(rejectionMessage(error)),
    onSuccess: () => queries.invalidateQueries(providersQuery()),
    onSettled: () => {
      setKey("");
      setCode("");
      action.reset();
    },
  });
  const begin = useMutation({
    mutationFn: (login: string) =>
      authRequest("/api/providers/login", ProviderLoginViewSchema, {
        method: "POST",
        body: { target, provider: login },
      }),
    onSuccess: () => queries.invalidateQueries(providersQuery()),
  });
  const state = login?.state;
  const waiting = state?.status === "starting" || state?.status === "authorizing";
  const busy = action.isPending || begin.isPending;
  const failure = actionError ?? (begin.error === null ? null : rejectionMessage(begin.error));
  const unreportedExpiry = connection.refreshable === false ? tokenExpiryUnknown : unknownTime;
  const unreportedRefresh = connection.refreshable === false ? noRefresh : unknownTime;
  const keyForm = (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        action.mutate({
          path: "/api/providers/key",
          method: "PUT",
          body: { target, provider, key },
        });
      }}
    >
      <Label htmlFor={`${target}-${provider}-key`}>{keyLabel}</Label>
      <Input
        id={`${target}-${provider}-key`}
        type="password"
        autoComplete="off"
        value={key}
        onChange={(event) => setKey(event.target.value)}
        required
      />
      <Button type="submit" disabled={busy}>
        {busy ? working : saveKey}
      </Button>
    </form>
  );
  return (
    <section className="flex flex-col gap-3 border-t py-4" aria-label={name}>
      <div className="flex items-center justify-between gap-3">
        <RowHeading name={name} mark={connection.mark} />
        <p className="flex shrink-0 text-xs" role="status">
          {connection.credential === null ? (
            <StatusNote tone="pending">{disconnected}</StatusNote>
          ) : (
            <StatusNote tone="success">
              {/* The check says connected; the word is for a reader who can't see it. */}
              <span className="sr-only">{`${connected} · `}</span>
              {connection.credential === "api-key" ? keyKind : subscriptionKind}
            </StatusNote>
          )}
        </p>
      </div>
      {(signIn !== null || connection.credential !== null) && (
        <div className="flex flex-wrap gap-2">
          {signIn !== null && (
            <CommandButton
              command={connection.credential === null ? connect(name) : replace(name)}
              variant="outline"
              disabled={busy || waiting}
              onClick={() => begin.mutate(signIn)}
            >
              {connection.credential === null ? connect(name) : replace(name)}
            </CommandButton>
          )}
          {connection.credential !== null && (
            <CommandButton
              command={disconnect(name)}
              variant="ghost"
              disabled={busy}
              onClick={() =>
                action.mutate({
                  path: "/api/providers/disconnect",
                  method: "POST",
                  body: { target, provider },
                })
              }
            >
              {disconnect(name)}
            </CommandButton>
          )}
        </div>
      )}
      {connection.credential === "subscription" && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <dt>{expires}</dt>
          <dd>
            {connection.expiresAt === null ? (
              unreportedExpiry
            ) : (
              <time dateTime={connection.expiresAt} className="font-mono tabular-nums">
                {timestampLabel(connection.expiresAt)}
              </time>
            )}
          </dd>
          <dt>{lastRefresh}</dt>
          <dd>
            {connection.lastRefresh === null ? (
              unreportedRefresh
            ) : (
              <time dateTime={connection.lastRefresh} className="font-mono tabular-nums">
                {timestampLabel(connection.lastRefresh)}
              </time>
            )}
          </dd>
        </dl>
      )}
      {connection.credential === "subscription" && connection.refreshable === false && (
        <p className="text-xs text-muted-foreground">{tokenReplacementHelp}</p>
      )}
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
          {signIn === "claude" ? (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (login !== undefined)
                  action.mutate({
                    path: "/api/providers/code",
                    method: "POST",
                    body: { id: login.id, code },
                  });
              }}
            >
              <Label htmlFor={`${target}-${provider}-code`}>{codeLabel}</Label>
              <Input
                id={`${target}-${provider}-code`}
                type="password"
                autoComplete="off"
                value={code}
                onChange={(event) => setCode(event.target.value)}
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
      {waiting && login !== undefined && (
        <Button
          className="w-fit"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            action.mutate({ path: `/api/providers/login/${login.id}`, method: "DELETE" })
          }
        >
          {cancelLogin}
        </Button>
      )}
      {state?.status === "failed" && <ErrorAlert message={state.message} />}
      {state?.status === "cancelled" && (
        <p role="status" className="text-muted-foreground">
          {cancelled}
        </p>
      )}
      {!waiting &&
        connection.accepts.apiKey &&
        (signIn === null ? (
          keyForm
        ) : (
          <details className="space-y-3">
            <summary className="w-fit cursor-pointer text-xs text-muted-foreground">
              {apiKeyChoice}
            </summary>
            {keyForm}
          </details>
        ))}
      {failure !== null && <ErrorAlert message={failure} />}
    </section>
  );
};
