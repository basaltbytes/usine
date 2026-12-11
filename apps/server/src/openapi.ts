import { DocumentationApi, UsineApi } from "@usine/api";
import { declaredStaleness } from "@usine/api/changes";
import { AuthApi, AuthenticationError } from "@usine/api/auth";
import { ProviderApi } from "@usine/api/providers";
import { SetupApi } from "@usine/api/setup";
import { authPermissions, publicAuthPaths } from "./auth/permissions.ts";
import { setupPermissions } from "./setup/permissions.ts";
import { CrossSiteRequest } from "@usine/api/errors";
import {
  conversationPermissions,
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
  [AuthApi.identifier]: authPermissions,
  [SetupApi.identifier]: setupPermissions,
  [ProviderApi.identifier]: Object.fromEntries(
    Object.keys(ProviderApi.endpoints).map((identifier) => [identifier, "setup" as const]),
  ),
  [DocumentationApi.identifier]: { openapi: "public" },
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
  SetupApi.endpoints.callback.path,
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

// The groups of the operator API, whose middleware declares `auth.unauthenticated` and
// `auth.cross_site_request`.
const operatorGroups: ReadonlySet<string> = new Set(
  Object.values(OperatorApi.groups).map(({ identifier }) => identifier),
);

export const operatorOpenApi = () => {
  const document = OpenApi.fromApi(UsineApi);
  const authenticationError = Schema.toJsonSchemaDocument(AuthenticationError).schema;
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
      const operatorOperation = operatorGroups.has(operation.operationId.split(".")[0] ?? "");
      // An operator endpoint declares the shared errors of its middleware, the cross-site refusal
      // among them.
      if (!operatorOperation)
        addForbiddenResponse(
          operation,
          // The fields inline the schema: the document lists the class only when an operator
          // endpoint names it.
          Schema.Struct(CrossSiteRequest.fields),
          "Requests with an Origin header require an allowed origin. Unknown origins receive no CORS headers.",
        );
      if (publicAuthPaths.has(path) || (method === "get" && publicOperatorPaths.has(path)))
        continue;
      operation.security = [{ bearer: [] }, { session: [] }];
      if (operatorOperation) continue;
      operation.responses["401"] = {
        description: "A valid instance token or browser session is required.",
        content: {
          "application/json": {
            schema: authenticationError,
          },
        },
      };
      if (method !== "get") {
        addForbiddenResponse(
          operation,
          AuthenticationError,
          "Browser session writes require a valid X-Usine-CSRF header.",
        );
      }
    }
  }
  return document;
};
