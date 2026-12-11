import { DocumentationApi, UsineApi } from "@usine/api";
import { declaredStaleness } from "@usine/api/changes";
import { AuthApi } from "@usine/api/auth";
import { ProviderApi } from "@usine/api/providers";
import { SetupApi } from "@usine/api/setup";
import { authPermissions, publicAuthPaths } from "./auth/permissions.ts";
import { setupPermissions } from "./setup/permissions.ts";
import { CrossSiteRequest, VersionMismatch } from "@usine/api/errors";
import { VersionsApi } from "@usine/api/versions";
import {
  conversationPermissions,
  operationsPermissions,
  operatorPermissions,
  viewsPermissions,
  walkthroughPermissions,
} from "@usine/orchestrator/operator/http";
import { OperatorApi } from "@usine/api/operator";
import { Option, Schema } from "effect";
import { OpenApi } from "effect/http-api";

/** The credential or permission that an operation requires. */
export const OperationPermission = Schema.Literals([
  "public",
  "read",
  "operate",
  "maintain",
  "admin",
  "session",
  "tokens",
  "local",
  "setup",
]);
export type OperationPermission = typeof OperationPermission.Type;

/** The OpenAPI extension that names the permission of an operation. */
export const PERMISSION_EXTENSION = "x-usine-permission";

/**
 * The OpenAPI extension that declares, on each GET operation, which change notices make its answer
 * stale: `"never"` or `{ on, utcDayRollover }`.
 */
export const STALE_ON_EXTENSION = "x-usine-stale-on";

const staleOnByOperation = declaredStaleness(UsineApi);

/** Reads the permission extension of a published operation. */
export const operationPermission = (operation: OpenApi.OpenAPISpecOperation) =>
  Schema.decodeUnknownOption(Schema.Struct({ [PERMISSION_EXTENSION]: OperationPermission }))(
    operation,
  ).pipe(Option.map((marked) => marked[PERMISSION_EXTENSION]));

const groupPermissions = {
  [OperatorApi.groups.operator.identifier]: operatorPermissions,
  [OperatorApi.groups.conversation.identifier]: conversationPermissions,
  [OperatorApi.groups.walkthrough.identifier]: walkthroughPermissions,
  [OperatorApi.groups.views.identifier]: viewsPermissions,
  [OperatorApi.groups.operations.identifier]: operationsPermissions,
  [AuthApi.identifier]: authPermissions,
  [SetupApi.identifier]: setupPermissions,
  [ProviderApi.identifier]: Object.fromEntries(
    Object.keys(ProviderApi.endpoints).map((identifier) => [identifier, "setup" as const]),
  ),
  [DocumentationApi.identifier]: { openapi: "public" },
  [VersionsApi.identifier]: { read: "public" },
} satisfies Record<string, Readonly<Record<string, OperationPermission>>>;

/** The permission of every published operation, keyed by OpenAPI operation ID (`operator.approve`). */
export const operationPermissions: ReadonlyMap<string, OperationPermission> = new Map(
  Object.entries(groupPermissions).flatMap(([group, permissions]) =>
    Object.entries(permissions).map(([identifier, permission]) => [
      `${group}.${identifier}`,
      permission,
    ]),
  ),
);

export const publicOperatorPaths = new Set<string>([
  OperatorApi.groups.operator.endpoints.serverVersion.path,
  OperatorApi.groups.operator.endpoints.serverReady.path,
  DocumentationApi.endpoints.openapi.path,
  VersionsApi.endpoints.read.path,
  SetupApi.endpoints.callback.path,
]);

/** The routes that tell a client of any version which versions the server runs. */
export const versionReadPaths: ReadonlySet<string> = new Set([
  OperatorApi.groups.operator.endpoints.serverVersion.path,
  VersionsApi.endpoints.read.path,
]);

const addForbiddenResponse = (
  operation: OpenApi.OpenAPISpecOperation,
  schema: Schema.Top,
  description: string,
) => {
  const forbidden = operation.responses["403"];
  const existingSchema = forbidden?.content?.["application/json"]?.schema;
  const additionalSchema = Schema.toJsonSchemaDocument(schema).schema;
  operation.responses["403"] = {
    ...forbidden,
    description: `${forbidden?.description ?? "Forbidden."} ${description}`,
    content: {
      ...forbidden?.content,
      "application/json": {
        schema:
          existingSchema !== undefined
            ? { anyOf: [existingSchema, additionalSchema] }
            : additionalSchema,
      },
    },
  };
};

const operationMethods: ReadonlyArray<OpenApi.OpenAPISpecMethodName> = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
];

// The groups whose middleware declares the shared errors, `auth.unauthenticated` and
// `auth.cross_site_request` among them: the operator API, sign-in, setup, and providers.
const guardedGroups: ReadonlySet<string> = new Set(
  [...Object.values(OperatorApi.groups), AuthApi, SetupApi, ProviderApi].map(
    ({ identifier }) => identifier,
  ),
);

export const operatorOpenApi = () => {
  const document = OpenApi.fromApi(UsineApi);
  document.components.securitySchemes = {
    bearer: {
      type: "http",
      scheme: "bearer",
      description: "Instance-issued token or local admin token.",
    },
    session: {
      type: "apiKey",
      in: "cookie",
      name: "usine_session",
      description: "Browser session. Writes also require X-Usine-CSRF.",
    },
  };
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of operationMethods) {
      const operation = item[method];
      if (operation === undefined) continue;
      const permission = operationPermissions.get(operation.operationId);
      if (permission !== undefined)
        Object.assign(operation, { [PERMISSION_EXTENSION]: permission });
      const staleOn = staleOnByOperation.get(operation.operationId);
      if (staleOn !== undefined) Object.assign(operation, { [STALE_ON_EXTENSION]: staleOn });
      const guarded = guardedGroups.has(operation.operationId.split(".")[0] ?? "");
      // A guarded endpoint declares the shared errors of its middleware, the cross-site refusal
      // among them.
      if (!guarded)
        addForbiddenResponse(
          operation,
          // The fields inline the schema: the document lists the class only when an operator
          // endpoint names it.
          Schema.Struct(CrossSiteRequest.fields),
          "Requests with an Origin header require an allowed origin. Unknown origins receive no CORS headers.",
        );
      // The version check answers every route but the two that a client of any version reads.
      if (versionReadPaths.has(path)) delete operation.responses[VersionMismatch.status];
      else if (!guarded)
        operation.responses[VersionMismatch.status] = {
          description: "The X-Usine-Api-Version header names another version than the server's.",
          content: {
            "application/json": {
              schema: Schema.toJsonSchemaDocument(Schema.Struct(VersionMismatch.fields)).schema,
            },
          },
        };
      if (publicAuthPaths.has(path) || (method === "get" && publicOperatorPaths.has(path)))
        continue;
      operation.security = [{ bearer: [] }, { session: [] }];
    }
  }
  return document;
};
