import { TokenScopes, scopeLabel } from "~/features/tokens/components/scopes";
import { usePluginOperationLabel } from "~/features/tokens/components/plugin-operations";
import { scopeCopy } from "./strings";
import { CommandButton } from "~/components/command-palette/button";
import { PageHeading } from "~/components/page";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { ErrorAlert } from "~/components/error-alert";
import type { TokenId } from "@usine/core/access";
import { authApi, rejectionMessage } from "~/lib/api";
import { tokensQuery } from "./queries";
import {
  title,
  description,
  empty,
  revoke,
  confirmRevoke,
  keepToken,
  lastUsed,
  created,
  expires,
  operationsLabel,
  noOperations,
  unknownOperationsLabel,
  unknownOperationsHint,
  pluginOperationsLabel,
} from "./strings";

export const TokensPage = () => {
  const { data } = useSuspenseQuery(tokensQuery());
  const queryClient = useQueryClient();
  const pluginOperationLabel = usePluginOperationLabel();
  const [editing, setEditing] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const remove = async (id: TokenId) => {
    setPending(true);
    setError(undefined);
    try {
      await authApi((client) => client.revokeToken({ params: { id } }));
      setSelected(undefined);
      await queryClient.invalidateQueries(tokensQuery());
    } catch (cause) {
      setError(rejectionMessage(cause));
    }
    setPending(false);
  };
  return (
    <section className="space-y-6 p-4 md:p-5">
      <div>
        <PageHeading title={title} />
        <p className="mt-2 text-sm text-muted-foreground">{description}</p>
      </div>
      <TokenScopes />
      {error !== undefined && <ErrorAlert message={error} />}
      {data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border">
          {data.map((token) => (
            <li key={token.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div>
                <p className="text-sm font-medium">{token.name}</p>
                <p>
                  {token.kind === "session"
                    ? scopeCopy.session
                    : token.scopes.length > 0
                      ? token.scopes.map(scopeLabel).join(", ")
                      : scopeCopy.none}
                </p>
                {token.operations !== undefined && (
                  <p className="text-sm">
                    {operationsLabel}:{" "}
                    {token.operations.length > 0 ? token.operations.join(", ") : noOperations}
                  </p>
                )}
                {token.pluginOperations.length > 0 && (
                  <p className="text-sm">
                    {pluginOperationsLabel}:{" "}
                    {token.pluginOperations.map(pluginOperationLabel).join(", ")}
                  </p>
                )}
                {token.unknownOperations !== undefined && (
                  <p className="text-sm text-destructive">
                    {unknownOperationsLabel}: {token.unknownOperations.join(", ")}.{" "}
                    {unknownOperationsHint}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {created} {new Date(token.createdAt).toLocaleDateString()} · {lastUsed}{" "}
                  {new Date(token.lastUsedAt).toLocaleString()}
                  {token.kind === "device" && token.expiresAt !== null && (
                    <>
                      {" "}
                      · {expires} {new Date(token.expiresAt).toLocaleString()}
                    </>
                  )}
                </p>
              </div>
              {editing === token.id && (
                <TokenScopes token={token} close={() => setEditing(undefined)} />
              )}
              <div className="flex gap-2">
                {token.kind === "device" && (
                  <Button variant="outline" onClick={() => setEditing(token.id)}>
                    {scopeCopy.edit}
                  </Button>
                )}
                {selected === token.id ? (
                  <>
                    <Button
                      variant="destructive"
                      disabled={pending}
                      onClick={() => void remove(token.id)}
                    >
                      {confirmRevoke}
                    </Button>
                    <Button variant="ghost" onClick={() => setSelected(undefined)}>
                      {keepToken}
                    </Button>
                  </>
                ) : (
                  <CommandButton
                    command={`${revoke} · ${token.name} · ${token.id}`}
                    variant="ghost"
                    disabled={pending}
                    onClick={() => setSelected(token.id)}
                  >
                    {revoke}
                  </CommandButton>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
