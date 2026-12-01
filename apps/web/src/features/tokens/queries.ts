import { PermissionGrant } from "@usine/core/access";
import { queryOptions } from "@tanstack/react-query";
import { Effect, Schema } from "effect";
import { authRequest } from "~/lib/auth";
const Token = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.Finite,
  lastUsedAt: Schema.Finite,
  kind: Schema.String,
  scopes: Schema.Array(PermissionGrant).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  operations: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  unknownOperations: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  expiresAt: Schema.NullOr(Schema.Finite).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
});
export const tokensQuery = () =>
  queryOptions({
    queryKey: ["tokens"],
    queryFn: () => authRequest("/api/tokens", Schema.Array(Token)),
  });
