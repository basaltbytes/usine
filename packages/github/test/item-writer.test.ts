import { jsonKey } from "@usine/core/json-key";
import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { GitHubItemNumber } from "../src/item.ts";
import { DateTime, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubApp } from "../src/github-app.ts";
import { appIdentityLayer } from "../src/identity/app.ts";
import { GitHubItemWriter, ItemLabelMutation } from "../src/item-writer.ts";
import {
  AppSlug,
  Installation,
  InstallationId,
  InstallationToken,
  InstallationWide,
} from "../src/installation.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const token = InstallationToken.make({
  value: Redacted.make("item-writer-token"),
  expiresAt: DateTime.makeUnsafe("2026-09-01T22:00:00Z"),
  scope: InstallationWide.make(),
});

const appLayer = Layer.succeed(GitHubApp)({
  installation: Effect.succeed(
    Installation.make({
      id: InstallationId.make(77),
      accountLogin: "basaltbytes",
      appSlug: AppSlug.make("usine-basaltbytes"),
      workflows: "granted",
      statuses: "granted",
      checks: "granted",
    }),
  ),
  repositories: Effect.die("unused installation repositories"),
  installationToken: Effect.succeed(token),
  botAccount: Effect.die("unused"),
  projectAccess: () => Effect.die("unused"),
  installationUrl: Effect.die("unused installation URL"),
  configureWebhook: () => Effect.die("unused webhook configuration"),
  deliveries: () => Effect.die("unused webhook deliveries"),
  workerToken: () => Effect.die("unused"),
});

const LabelRequest = Schema.Struct({ labels: Schema.Array(Schema.String) });

describe("GitHubItemWriter", () => {
  it.effect("mutates only lane labels while preserving truncated and concurrent labels", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    // The polled Item slice exposes only the first 50 of these labels.
    const unrelated = Array.from({ length: 60 }, (_, index) => `unrelated-${index}`);
    const current = new Set([...unrelated, "ready"]);
    let concurrentAdded = false;
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        requests.push(request);
        if (request.method === "POST") {
          assert.strictEqual(request.body._tag, "Uint8Array");
          if (request.body._tag === "Uint8Array") {
            const body = yield* Schema.decodeEffect(Schema.fromJsonString(LabelRequest))(
              new TextDecoder().decode(request.body.body),
            );
            body.labels.forEach((label) => current.add(label));
          }
          // An unrelated label arrives after the stale projection, during the multi-request lane move.
          current.add("concurrent-label");
          concurrentAdded = true;
        } else if (request.method === "DELETE") {
          const removed = current.delete(decodeURIComponent(request.url.split("/").at(-1) ?? ""));
          if (!removed) {
            return yield* Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
            );
          }
        }
        const decodedValue1 = jsonKey([...current].map((name) => ({ name })));
        return yield* Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(decodedValue1, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.EncodeError({ request: request, cause }),
            }),
        ),
      ),
    );
    const layer = GitHubItemWriter.layer.pipe(
      Layer.provide(appIdentityLayer.pipe(Layer.provide(appLayer))),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    );

    return Effect.gen(function* () {
      const writer = yield* GitHubItemWriter;
      const applied = yield* writer.updateLabels(
        repository,
        GitHubItemNumber.make(33),
        ItemLabelMutation.make({
          add: ["ready-for-review"],
          remove: ["ready", "stale-lane-label"],
        }),
      );
      assert.strictEqual(concurrentAdded, true);
      assert.strictEqual(requests.length, 3);
      assert.deepStrictEqual(
        requests.map(({ method }) => method),
        ["POST", "DELETE", "DELETE"],
      );
      const addRequest = requests[0];
      assert(addRequest !== undefined);
      assert.strictEqual(
        addRequest.url,
        "https://api.github.com/repos/basaltbytes/usine/issues/33/labels",
      );
      assert.strictEqual(addRequest.headers.authorization, "Bearer item-writer-token");
      assert.strictEqual(addRequest.body._tag, "Uint8Array");
      if (addRequest.body._tag !== "Uint8Array") return;
      const body = yield* Schema.decodeEffect(Schema.fromJsonString(LabelRequest))(
        new TextDecoder().decode(addRequest.body.body),
      );
      assert.deepStrictEqual(body.labels, ["ready-for-review"]);
      assert.strictEqual(
        requests[1]?.url,
        "https://api.github.com/repos/basaltbytes/usine/issues/33/labels/ready",
      );
      assert.strictEqual(
        requests[2]?.url,
        "https://api.github.com/repos/basaltbytes/usine/issues/33/labels/stale-lane-label",
      );
      assert.strictEqual(applied.includes("ready"), false);
      assert.strictEqual(applied.includes("ready-for-review"), true);
      assert.strictEqual(applied.includes("concurrent-label"), true);
      assert(unrelated.every((label) => applied.includes(label)));
    }).pipe(Effect.provide(layer));
  });
});

it.effect("removes labels without sending an empty additions request", () => {
  const methods: Array<string> = [];
  const client = HttpClient.make((request) => {
    methods.push(request.method);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response("[]", { headers: { "content-type": "application/json" } }),
      ),
    );
  });
  const layer = GitHubItemWriter.layer.pipe(
    Layer.provide(appIdentityLayer.pipe(Layer.provide(appLayer))),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );
  return Effect.gen(function* () {
    yield* (yield* GitHubItemWriter).updateLabels(
      repository,
      GitHubItemNumber.make(815),
      ItemLabelMutation.make({ add: [], remove: ["agent-in-progress"] }),
    );
    assert.deepStrictEqual(methods, ["DELETE"]);
  }).pipe(Effect.provide(layer));
});
