import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PermissionGrant,
  ProjectScope,
  administratorPermissions,
  permits,
  InstanceScope,
} from "@usine/core/access";
import { CreateToken, TokenScopes as TokenScopesPayload } from "@usine/api/auth";
import type { TokenId } from "@usine/core/access";
import { Effect, Schema } from "effect";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ErrorAlert } from "~/components/error-alert";
import { usePermissions, sessionQuery } from "~/lib/permissions";
import { configurationQuery } from "~/lib/configuration/queries";
import { tokensQuery } from "~/features/tokens/queries";
import { scopeCopy } from "~/features/tokens/strings";
import { authApi, rejectionMessage } from "~/lib/api";

const grantKey = (grant: PermissionGrant) =>
  `${grant.permission}:${grant.scope._tag === "Instance" ? "instance" : grant.scope.project}`;
export const scopeLabel = (grant: PermissionGrant) =>
  grant.permission === "admin"
    ? scopeCopy.instance
    : `${scopeCopy[grant.permission]} · ${grant.scope._tag === "Instance" ? "Instance" : grant.scope.project}`;
type TokenScopesProps = {
  readonly token?: {
    readonly id: TokenId;
    readonly scopes: ReadonlyArray<PermissionGrant>;
    readonly operations?: ReadonlyArray<string>;
  };
  readonly close?: () => void;
};
/** The encoded body of `createToken`. */
type TokenCreation = {
  readonly name: string;
  readonly scopes: ReadonlyArray<typeof PermissionGrant.Encoded>;
  operations?: ReadonlyArray<string>;
  expiresAt?: number;
};
/** The encoded body of `setScopes`; null `operations` removes the ceiling. */
type ScopeEdit = {
  readonly scopes: ReadonlyArray<typeof PermissionGrant.Encoded>;
  operations?: ReadonlyArray<string> | null;
};
/** Splits the operation field into operation IDs, such as `operator.approve`. */
const operationList = (text: string) =>
  text
    .split(/[\s,]+/u)
    .map((operation) => operation.trim())
    .filter((operation) => operation !== "");
export const TokenScopes = ({ token, close }: TokenScopesProps) => {
  const permissions = usePermissions();
  const configuration = useQuery(configurationQuery());
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ReadonlyArray<PermissionGrant>>(
    token?.scopes.filter((grant) => permits(permissions, grant.permission, grant.scope)) ?? [],
  );
  const initialOperations = token?.operations?.join(", ") ?? "";
  const [operations, setOperations] = useState(initialOperations);
  const [expires, setExpires] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const operationsHintId = useId();
  const choices = permits(permissions, "admin", InstanceScope.make())
    ? [
        ...administratorPermissions,
        ...(configuration.data?.projects ?? []).flatMap((project) => {
          const id = project.id;
          return id === undefined
            ? []
            : (["read", "operate", "maintain"] as const).map((permission) =>
                PermissionGrant.make({ permission, scope: ProjectScope.make({ project: id }) }),
              );
        }),
      ]
    : permissions;
  const save = async () => {
    setPending(true);
    setError("");
    try {
      const scopes = Schema.encodeSync(Schema.Array(PermissionGrant))(selected);
      const ceiling = operationList(operations);
      if (token === undefined) {
        const body: TokenCreation = { name, scopes };
        if (ceiling.length > 0) body.operations = ceiling;
        if (expires !== "") body.expiresAt = new Date(expires).getTime();
        const issued = await authApi((client) =>
          Schema.decodeEffect(CreateToken)(body).pipe(
            Effect.flatMap((payload) => client.createToken({ payload })),
          ),
        );
        setSecret(issued.token);
      } else {
        const body: ScopeEdit = { scopes };
        // An unchanged field keeps the stored ceiling; an emptied field removes it.
        if (operations !== initialOperations) {
          if (ceiling.length > 0) body.operations = ceiling;
          else body.operations = null;
        }
        await authApi((client) =>
          Schema.decodeEffect(TokenScopesPayload)(body).pipe(
            Effect.flatMap((payload) => client.setScopes({ params: { id: token.id }, payload })),
          ),
        );
      }
      await Promise.all([
        client.invalidateQueries(tokensQuery()),
        client.invalidateQueries(sessionQuery()),
      ]);
      if (close !== undefined) close();
    } catch (cause) {
      setError(rejectionMessage(cause));
    }
    setPending(false);
  };
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {token === undefined && (
        <Label className="flex flex-col items-start">
          {scopeCopy.name}
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={100}
          />
        </Label>
      )}
      <fieldset className="space-y-2">
        <legend>{scopeCopy.title}</legend>
        {choices.map((grant) => (
          <Label key={grantKey(grant)} className="flex">
            <Checkbox
              checked={selected.some((entry) => grantKey(entry) === grantKey(grant))}
              onCheckedChange={(checked) =>
                setSelected((previous) =>
                  checked
                    ? [...previous, grant]
                    : previous.filter((entry) => grantKey(entry) !== grantKey(grant)),
                )
              }
            />
            {scopeLabel(grant)}
          </Label>
        ))}
      </fieldset>
      <div className="flex flex-col items-start gap-2">
        <Label className="flex w-full flex-col items-start">
          {scopeCopy.operations}
          <Input
            value={operations}
            onChange={(event) => setOperations(event.target.value)}
            placeholder="operator.overview, operator.approve"
            aria-describedby={operationsHintId}
          />
        </Label>
        <p id={operationsHintId} className="text-xs text-muted-foreground">
          {scopeCopy.operationsHint}
        </p>
      </div>
      {token === undefined && (
        <Label className="flex flex-col items-start">
          {scopeCopy.expires}
          <Input
            type="datetime-local"
            value={expires}
            onChange={(event) => setExpires(event.target.value)}
          />
        </Label>
      )}
      {error && <ErrorAlert message={error} />}
      {secret && (
        <Label className="flex flex-col items-start">
          {scopeCopy.once}
          <Input readOnly value={secret} />
        </Label>
      )}
      <Button type="submit" disabled={pending}>
        {token === undefined ? scopeCopy.create : scopeCopy.save}
      </Button>
      {close && (
        <Button type="button" variant="ghost" onClick={close}>
          {scopeCopy.cancel}
        </Button>
      )}
    </form>
  );
};
