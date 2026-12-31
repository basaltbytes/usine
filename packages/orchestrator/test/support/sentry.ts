import { assert } from "@effect/vitest";
import { sourceItemKey } from "@usine/core/item";
import { StreamName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { ItemContentHash, ItemProjection } from "@usine/engine/item-projection";
import { SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import sentryPlugin from "@usine/plugin-sentry";
import { DateTime, Effect, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

/** An issue as Sentry's API returns it. */
export const sentryIssue = () => ({
  id: "1",
  shortId: "API-1",
  title: "Exception",
  level: "error",
  status: "unresolved",
  substatus: "new",
  project: { slug: "api", id: "1", name: "API", platform: "node" },
  permalink: "https://sentry.io/issues/1/",
  count: "1",
  userCount: 1,
  firstSeen: "1970-01-01T00:00:02Z",
  lastSeen: "1970-01-01T00:00:02Z",
});

const sentry = sentryPlugin.name;
export const sentryStream = StreamName.make("sentry.issue");
export const sentryKey = (id: string) => sourceItemKey(sentry, ["basaltbytes", id]);

/** The Sentry plugin's source, against a Sentry that has every issue it is asked for. */
export const sentrySource = Effect.gen(function* () {
  const { source } = yield* Sources;
  assert(Option.isSome(source));
  return source.value;
}).pipe(
  Effect.provide(
    testLayer(sentryPlugin, {
      settings: {
        organization: "basaltbytes",
        projects: ["api"],
        pollMinutes: 5,
        baseUrl: "https://sentry.io",
      },
      secrets: new Map([[SecretId.make("token"), "test-token"]]),
      http: HttpClient.make((request, url) => {
        const id = url.pathname.split("/").at(-2) ?? "";
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              ...sentryIssue(),
              id,
              shortId: `CONVEX-${id}`,
              title: "Error: write conflict",
              permalink: `https://basaltbytes.sentry.io/issues/${id}/`,
            }),
          ),
        );
      }),
    }),
  ),
);

/** The stored observation of Sentry issue `id`, with the payload that the plugin gives it. */
export const sentryItem = Effect.fn(function* (id: string) {
  const { current } = yield* sentrySource;
  assert(Option.isSome(current));
  const itemKey = sentryKey(id);
  const read = yield* current.value({
    item: itemKey,
    stream: sentryStream,
    repository: RepositoryName.make("basaltbytes/usine"),
    observedAt: DateTime.makeUnsafe("2026-12-30T08:59:00.000Z"),
    payload: {},
  });
  assert(read._tag === "Present");
  return ItemProjection.make({
    itemKey,
    repository: Option.none(),
    source: sentry,
    stream: sentryStream,
    ordinal: 1,
    contentHash: ItemContentHash.make(id),
    payload: read.payload,
  });
});
