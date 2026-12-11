import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { StaleOn } from "./changes.ts";

/**
 * The header in which a client names the version that it must match, and in which every response
 * names the server's. Before v1, both are a usine release, such as `0.14.0`. A request without it
 * is served.
 */
export const ApiVersionHeader = "x-usine-api-version";

/** The versions of a usine server, which a client reads before any other request. */
export const ApiVersions = Schema.Struct({
  release: Schema.String.annotate({
    description:
      "The server's usine release, the version of `@usine/server`. Before v1, a client must have this version.",
  }),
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
      "Public. Returns the server's release and the version of its API contract. A client reads it before any other request, and stops when its own version doesn't match.",
    ),
);
