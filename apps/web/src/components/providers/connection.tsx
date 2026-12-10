import { ArrowsClockwiseIcon, KeyIcon, LinkBreakIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Redacted } from "effect";
import { useState } from "react";
import type { ProviderLoginView } from "@usine/api/providers";
import type { ProviderConnection, SubscriptionLogin } from "@usine/core/agent/provider";
import type { BrandMark } from "@usine/core/agent/mark";
import { BrandMarkIcon } from "~/components/brand-mark";
import { CommandButton } from "~/components/command-palette/button";
import { IconAction } from "~/components/icon-action";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "~/components/ui/item";
import { Label } from "~/components/ui/label";
import { providersApi, rejectionMessage } from "~/lib/api";
import { providersQuery } from "~/lib/providers/queries";
import { ProviderPanel, providerPanelShown } from "./panel";
import { ProviderStatus } from "./status";
import {
  apiKeyChoice,
  cancelKey,
  connect,
  disconnect,
  keyLabel,
  providerName,
  replace,
  saveKey,
  working,
} from "./strings";

type ProviderUnavailableRowProps = {
  readonly name: string;
  readonly mark: BrandMark | null;
  readonly message: string;
};

/** The row of a provider whose status couldn't be read: its name and why. */
export const ProviderUnavailableRow = ({ name, mark, message }: ProviderUnavailableRowProps) => (
  <Item variant="row" role="listitem" aria-label={name}>
    {mark !== null && (
      <ItemMedia>
        <BrandMarkIcon mark={mark} />
      </ItemMedia>
    )}
    <ItemContent>
      <ItemTitle>
        <h3>{name}</h3>
      </ItemTitle>
      <p className="text-xs text-muted-foreground" role="status">
        {message}
      </p>
    </ItemContent>
  </Item>
);

type ProviderConnectionRowProps = {
  readonly target: string;
  readonly connection: ProviderConnection;
  readonly login: ProviderLoginView | undefined;
};

/**
 * One provider on one line: its mark and name, its status, and its actions. A connected provider's
 * actions are icons; one that isn't connected has a labelled button. A sign-in in progress and the
 * API key form open under the line.
 */
export const ProviderConnectionRow = ({
  target,
  connection,
  login,
}: ProviderConnectionRowProps) => {
  const queries = useQueryClient();
  const [key, setKey] = useState("");
  const [code, setCode] = useState("");
  const [keyOpen, setKeyOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const name = providerName(connection);
  const { provider } = connection;
  const signIn = connection.accepts.login;
  const action = useMutation({
    gcTime: 0,
    mutationFn: (request: () => Promise<{ readonly ok: boolean }>) => request(),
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
    mutationFn: (login: SubscriptionLogin) =>
      providersApi((client) => client.begin({ payload: { target, provider: login } })),
    onSuccess: () => queries.invalidateQueries(providersQuery()),
  });
  const state = login?.state;
  const waiting = state?.status === "starting" || state?.status === "authorizing";
  const busy = action.isPending || begin.isPending;
  const connected = connection.credential !== null;
  const id = `${target}-${provider}`;
  const keyForm = keyOpen ? (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        action.mutate(() =>
          providersApi((client) =>
            client.key({ payload: { target, provider, key: Redacted.make(key) } }),
          ),
        );
        setKeyOpen(false);
      }}
    >
      <Label htmlFor={`${id}-key`}>{keyLabel}</Label>
      <Input
        id={`${id}-key`}
        type="password"
        autoComplete="off"
        autoFocus
        value={key}
        onChange={(event) => setKey(event.target.value)}
        required
      />
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? working : saveKey}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setKeyOpen(false)}>
          {cancelKey}
        </Button>
      </div>
    </form>
  ) : null;
  const panel = {
    login,
    failure: actionError ?? (begin.error === null ? null : rejectionMessage(begin.error)),
    keyForm,
  };
  return (
    <Item variant="row" role="listitem" aria-label={name}>
      {connection.mark !== null && (
        <ItemMedia>
          <BrandMarkIcon mark={connection.mark} />
        </ItemMedia>
      )}
      {/* On a phone, the status goes under the name, so the name keeps its width. */}
      <ItemContent className="sm:flex-row sm:items-center sm:justify-between">
        <ItemTitle>
          <h3>{name}</h3>
        </ItemTitle>
        <ProviderStatus connection={connection} name={name} />
      </ItemContent>
      <ItemActions className="ml-auto">
        {signIn !== null &&
          (connected ? (
            <IconAction
              command
              label={replace(name)}
              disabled={busy || waiting}
              onClick={() => begin.mutate(signIn)}
            >
              <ArrowsClockwiseIcon aria-hidden="true" />
            </IconAction>
          ) : (
            <CommandButton
              command={connect(name)}
              variant="outline"
              disabled={busy || waiting}
              onClick={() => begin.mutate(signIn)}
            >
              {connect(name)}
            </CommandButton>
          ))}
        {connection.accepts.apiKey &&
          (signIn === null && !connected ? (
            <Button variant="outline" aria-expanded={keyOpen} onClick={() => setKeyOpen(!keyOpen)}>
              {apiKeyChoice}
            </Button>
          ) : (
            <IconAction
              label={apiKeyChoice}
              aria-expanded={keyOpen}
              disabled={waiting}
              onClick={() => setKeyOpen(!keyOpen)}
            >
              <KeyIcon aria-hidden="true" />
            </IconAction>
          ))}
        {connected && (
          <IconAction
            command
            label={disconnect(name)}
            disabled={busy}
            onClick={() =>
              action.mutate(() =>
                providersApi((client) => client.disconnect({ payload: { target, provider } })),
              )
            }
          >
            <LinkBreakIcon aria-hidden="true" />
          </IconAction>
        )}
      </ItemActions>
      {providerPanelShown(panel) && (
        <ItemFooter>
          <ProviderPanel
            id={id}
            {...panel}
            pastesCode={signIn === "claude"}
            code={code}
            onCode={setCode}
            submitCode={() => {
              if (login !== undefined)
                action.mutate(() =>
                  providersApi((client) =>
                    client.code({ payload: { id: login.id, code: Redacted.make(code) } }),
                  ),
                );
            }}
            cancel={() => {
              if (login !== undefined)
                action.mutate(() =>
                  providersApi((client) => client.cancel({ params: { id: login.id } })),
                );
            }}
            busy={busy}
          />
        </ItemFooter>
      )}
    </Item>
  );
};
