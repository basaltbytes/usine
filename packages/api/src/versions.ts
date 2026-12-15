import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { StaleOn } from "./changes.ts";

/** The request and response header for the API fingerprint or an exact release. */
export const ApiVersionHeader = "x-usine-api-version";

/** The first 64 bits of the API contract's SHA-256 digest, as lowercase hex. */
export const ApiContract = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/u)).pipe(
  Schema.brand("ApiContract"),
);
export type ApiContract = typeof ApiContract.Type;

/** The versions of a usine server, which a client reads before any other request. */
export const ApiVersions = Schema.Struct({
  release: Schema.String.annotate({
    description: "The server's usine release, the version of `@usine/server`.",
  }),
  contract: Schema.optionalKey(
    ApiContract.annotate({
      description:
        "The 0.x API contract fingerprint. Older servers omit it and require an exact release match.",
    }),
  ),
  api: Schema.String.annotate({
    description: "The version of the `@usine/api` contract that the server was built with.",
  }),
  major: Schema.NullOr(Schema.Int).annotate({
    description: "The major version of the API that the server serves; `null` before v1.",
  }),
  revision: Schema.NullOr(Schema.Int).annotate({
    description: "The minor version of `@usine/api` within `major`; `null` before v1.",
  }),
  minimumClientRevision: Schema.NullOr(Schema.Int).annotate({
    description: "The lowest revision of `major` that the server serves; `null` before v1.",
  }),
}).annotate({ title: "ApiVersions" });
export type ApiVersions = typeof ApiVersions.Type;

/**
 * The versions route, outside any versioned path. It is public and answers whatever version the
 * request's header names, so that a client of any version can read it.
 */
export const VersionsApi = HttpApiGroup.make("versions").add(
  HttpApiEndpoint.get("read", "/api/versions", { success: ApiVersions })
    .annotate(StaleOn, "never")
    .annotate(OpenApi.Summary, "Read the server's versions")
    .annotate(
      OpenApi.Description,
      "Public. Returns the server's release, API version, and contract fingerprint. A client checks compatibility before sending authenticated requests.",
    ),
);
