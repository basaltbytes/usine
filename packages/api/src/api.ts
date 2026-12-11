import { StaleOn } from "./changes.ts";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { AuthApi } from "./auth.ts";
import { OperatorApi } from "./operator/operator.ts";
import { ProviderApi } from "./providers.ts";
import { SetupApi } from "./setup.ts";
import { VersionsApi } from "./versions.ts";

/** The OpenAPI document of the instance API. */
export const DocumentationApi = HttpApiGroup.make("documentation").add(
  HttpApiEndpoint.get("openapi", "/api/openapi.json", {
    success: Schema.Record(Schema.String, Schema.Unknown).annotate({
      title: "OpenAPI document",
      description: "OpenAPI 3.1 description of the instance HTTP API.",
    }),
  })
    .annotate(StaleOn, "never")
    .annotate(OpenApi.Summary, "Read the API schema")
    .annotate(
      OpenApi.Description,
      "Public OpenAPI 3.1 document generated from the registered API contracts.",
    ),
);

/**
 * The sign-in, setup, and provider groups. A server serves them apart from the operator groups,
 * under their own middleware.
 */
export const AccountApi = HttpApi.make("AccountApi").add(AuthApi, SetupApi, ProviderApi);

/** The whole instance API: what a client builds its client from, and what the OpenAPI document describes. */
export const UsineApi = OperatorApi.add(
  AuthApi,
  SetupApi,
  ProviderApi,
  DocumentationApi,
  VersionsApi,
);
