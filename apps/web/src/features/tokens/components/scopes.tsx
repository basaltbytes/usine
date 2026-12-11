import { useQueryClient } from "@tanstack/react-query";
import { PermissionGrant } from "@usine/core/access";
import { CreateToken, TokenScopes as TokenScopesPayload } from "@usine/api/auth";
import type { TokenId } from "@usine/core/access";
import { Effect, Schema } from "effect";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ErrorAlert } from "~/components/error-alert";
import { useGrantable, sessionQuery } from "~/lib/permissions";
import { tokensQuery } from "~/features/tokens/queries";
import { scopeCopy } from "~/features/tokens/strings";
import { authApi, rejectionMessage } from "~/lib/api";
import { PluginOperationChoices } from "./plugin-operations";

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
    readonly pluginOperations?: ReadonlyArray<string>;
  };
  readonly close?: () => void;
};
/** The encoded body of `createToken`. */
type TokenCreation = {
  readonly name: string;
  readonly scopes: ReadonlyArray<typeof PermissionGrant.Encoded>;
  operations?: ReadonlyArray<string>;
  pluginOperations?: ReadonlyArray<string>;
  expiresAt?: number;
};
/**
 * The encoded body of `setScopes`; null `operations` removes the ceiling, and absent
 * `pluginOperations` keeps the listed plugin operations.
 */
type ScopeEdit = {
  readonly scopes: ReadonlyArray<typeof PermissionGrant.Encoded>;
  operations?: ReadonlyArray<string> | null;
  pluginOperations?: ReadonlyArray<string>;
};
/** Returns whether two grants give the same permission on the same scope. */
const sameGrant = (a: PermissionGrant, b: PermissionGrant) =>
  a.permission === b.permission &&
  a.scope._tag === b.scope._tag &&
  (a.scope._tag === "Instance" ||
    (b.scope._tag === "Project" && a.scope.project === b.scope.project));

/** Splits the operation field into operation IDs, such as `operator.approve`. */
const operationList = (text: string) =>
  text
    .split(/[\s,]+/u)
    .map((operation) => operation.trim())
    .filter((operation) => operation !== "");
export const TokenScopes = ({ token, close }: TokenScopesProps) => {
  const choices = useGrantable();
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ReadonlyArray<PermissionGrant>>(
    token?.scopes.filter((grant) => choices.some((choice) => sameGrant(choice, grant))) ?? [],
  );
  const initialOperations = token?.operations?.join(", ") ?? "";
  const [operations, setOperations] = useState(initialOperations);
  const initialPluginOperations = token?.pluginOperations ?? [];
  const [pluginOperations, setPluginOperations] = useState(initialPluginOperations);
  const [expires, setExpires] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const operationsHintId = useId();
  const save = async () => {
    setPending(true);
    setError("");
    try {
      const scopes = Schema.encodeSync(Schema.Array(PermissionGrant))(selected);
      const ceiling = operationList(operations);
      if (token === undefined) {
        const body: TokenCreation = { name, scopes };
        if (ceiling.length > 0) body.operations = ceiling;
        if (pluginOperations.length > 0) body.pluginOperations = pluginOperations;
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
        if (pluginOperations.join(",") !== initialPluginOperations.join(","))
          body.pluginOperations = pluginOperations;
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
      <PluginOperationChoices selected={pluginOperations} onChange={setPluginOperations} />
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
