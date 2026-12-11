import { Option, Schema } from "effect";
import { OpenApi } from "effect/http-api";
import { UsineApi } from "./api.ts";
import { AuthApi } from "./auth.ts";
import { declaredStaleness } from "./changes.ts";
import { CrossSiteRequest, VersionMismatch } from "./errors/errors.ts";
import { OperatorApi } from "./operator/operator.ts";
import {
  OperationPermission,
  operationPermissions,
  publicAuthPaths,
  publicOperatorPaths,
  versionReadPaths,
} from "./permissions.ts";
import { ProviderApi } from "./providers.ts";
import { SetupApi } from "./setup.ts";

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

/**
 * Returns the OpenAPI 3.1 document of `UsineApi`, the one that `@usine/api` ships as
 * `openapi.json` and that an instance serves at `/api/openapi.json`: each operation with its
 * permission in `x-usine-permission`, each GET operation with its staleness in `x-usine-stale-on`,
 * and its security schemes. `info.version` is `version`, the version of `@usine/api`; a caller that
 * reads only the operations can leave it out.
 */
export const operatorOpenApi = (version?: string) => {
  const document = OpenApi.fromApi(UsineApi);
  if (version !== undefined) document.info.version = version;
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

/** The operations of `document` that have no `x-usine-permission`, as `METHOD /path`. */
export const unmarkedOperations = (document: OpenApi.OpenAPISpec): ReadonlyArray<string> =>
  Object.entries(document.paths).flatMap(([path, item]) =>
    operationMethods.flatMap((method) => {
      const operation = item[method];
      return operation === undefined || PERMISSION_EXTENSION in operation
        ? []
        : [`${method.toUpperCase()} ${path}`];
    }),
  );
