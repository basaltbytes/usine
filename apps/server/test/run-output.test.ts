import { gitHubItemKey } from "@usine/github/item";
import { testViewer } from "./support/viewer.ts";
import { assert, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { AttemptId } from "@usine/core/attempt";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { StepOutputName, StepOutputSha256, StepOutputType } from "@usine/core/step/output";
import { StepOutputPrunedError, StoredStepOutput } from "@usine/engine/step-outputs";
import { Operator, StepOutputNotFoundError } from "@usine/orchestrator/operator";
import { DateTime, Effect, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import { gunzipSync, gzipSync } from "node:zlib";
import { apiRoutes } from "../src/http.ts";
import { responseCompression } from "../src/compression.ts";
import { operatorOpenApi } from "@usine/api/openapi";
import { apiCatalogs } from "./streams.ts";

const runId = RunId.make("run-walkthrough");
const content = { format: 1, title: "Walk through the reader", sections: ["x".repeat(4_000)] };
const text = jsonKey(content);
const sha256 = StepOutputSha256.make("d".repeat(64));
const stored = {
  output: StoredStepOutput.make({
    attemptId: AttemptId.make("attempt-1"),
    runId,
    stepName: StepName.make("run"),
    repository: RepositoryName.make("acme/demo"),
    itemKey: gitHubItemKey(RepositoryName.make("acme/demo"), 7),
    name: StepOutputName.make("walkthrough"),
    type: StepOutputType.make("balade.walkthrough"),
    commit: Option.some(CommitSha.make("a".repeat(40))),
    size: text.length,
    sha256,
    createdAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
  }),
  gzip: new Uint8Array(gzipSync(text)),
};
// A stored body that isn't gzip, as a damaged database row would hold.
const corrupt = {
  output: StoredStepOutput.make({ ...stored.output, name: StepOutputName.make("corrupt") }),
  gzip: new Uint8Array([1, 2, 3, 4, 5]),
};

const app = HttpRouter.toWebHandler(
  Layer.merge(apiRoutes, responseCompression).pipe(
    Layer.provide(apiCatalogs),
    HttpRouter.provideRequest(
      Layer.mock(Operator)({
        viewer: testViewer(),
        runOutput: (run, output) =>
          run !== runId
            ? Effect.fail(StepOutputNotFoundError.make({ runId: run, output }))
            : output === stored.output.name
              ? Effect.succeed(stored)
              : output === corrupt.output.name
                ? Effect.succeed(corrupt)
                : output === "pruned"
                  ? Effect.fail(
                      StepOutputPrunedError.make({
                        attemptId: stored.output.attemptId,
                        output,
                        prunedAt: DateTime.makeUnsafe("2026-12-04T03:00:00Z"),
                      }),
                    )
                  : Effect.fail(StepOutputNotFoundError.make({ runId: run, output })),
      }),
    ),
  ),
  { disableLogger: true },
);

const read = (path: string, headers: Record<string, string> = {}) =>
  Effect.promise(() => app.handler(new Request(`http://localhost${path}`, { headers })));
const bytes = (response: Response) =>
  Effect.promise(() => response.arrayBuffer().then((body) => new Uint8Array(body)));

it.live("serves an output's stored gzip body with a validator that never changes", () =>
  Effect.gen(function* () {
    const path = `/api/runs/${runId}/outputs/walkthrough`;
    const gzipped = yield* read(path, { "accept-encoding": "br, gzip" });
    assert.strictEqual(gzipped.status, 200);
    assert.strictEqual(gzipped.headers.get("content-type"), "application/json");
    assert.strictEqual(gzipped.headers.get("content-encoding"), "gzip");
    assert.strictEqual(gzipped.headers.get("etag"), `W/"${sha256}"`);
    assert.strictEqual(
      gzipped.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    );
    // The stored body is sent as it is, not compressed again.
    const sent = yield* bytes(gzipped);
    assert.deepStrictEqual(sent, stored.gzip);

    const plain = yield* read(path);
    assert.strictEqual(plain.status, 200);
    assert.strictEqual(plain.headers.get("content-encoding"), null);
    assert.strictEqual(plain.headers.get("etag"), `W/"${sha256}"`);
    const decoded = yield* bytes(plain);
    assert.strictEqual(new TextDecoder().decode(decoded), text);

    const unchanged = yield* read(path, {
      "accept-encoding": "gzip",
      "if-none-match": `"${sha256}"`,
    });
    assert.strictEqual(unchanged.status, 304);
    assert.strictEqual(unchanged.headers.get("etag"), `W/"${sha256}"`);
    assert.strictEqual(
      unchanged.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    );
    const empty = yield* bytes(unchanged);
    assert.strictEqual(empty.length, 0);
    const any = yield* read(path, { "accept-encoding": "gzip", "if-none-match": "*" });
    assert.strictEqual(any.status, 304);

    const changed = yield* read(path, {
      "accept-encoding": "gzip",
      "if-none-match": `"other", W/"${"e".repeat(64)}"`,
    });
    assert.strictEqual(changed.status, 200);
    const changedBody = yield* bytes(changed);
    assert.deepStrictEqual(changedBody, stored.gzip);
    assert.strictEqual(gunzipSync(stored.gzip).toString("utf8"), text);
  }),
);

it.live("answers usine.store_failed for a corrupt body read without gzip", () =>
  Effect.gen(function* () {
    const failed = yield* read(`/api/runs/${runId}/outputs/corrupt`);
    assert.strictEqual(failed.status, 500);
    const body = yield* Effect.promise(() => failed.json());
    assert.strictEqual(body.code, "usine.store_failed");
    assert.strictEqual(body.data.store, "runtime");
  }),
);

it.live("answers 404 for an output that the run didn't store", () =>
  Effect.gen(function* () {
    const missing = yield* read(`/api/runs/${runId}/outputs/other`);
    assert.strictEqual(missing.status, 404);
    const body = yield* Effect.promise(() => missing.json());
    assert.deepStrictEqual(body, {
      code: "run.output_not_found",
      data: { runId, output: "other" },
      message: `Run ${runId} has no output named other.`,
    });
    const invalid = yield* read(`/api/runs/${runId}/outputs/Not%20a%20slug`);
    assert.strictEqual(invalid.status, 400);
  }),
);

it.live("answers 410 for an output whose content retention removed", () =>
  Effect.gen(function* () {
    const gone = yield* read(`/api/runs/${runId}/outputs/pruned`, { "accept-encoding": "gzip" });
    assert.strictEqual(gone.status, 410);
    const body = yield* Effect.promise(() => gone.json());
    assert.deepStrictEqual(body, {
      code: "run.output_pruned",
      data: { output: "pruned", prunedAt: "2026-12-04T03:00:00.000Z" },
      message:
        "The content of output pruned was removed after its item closed, by settings.output_retention_days.",
    });
  }),
);

it("documents the output read in the published OpenAPI document", () => {
  const operation = operatorOpenApi().paths["/api/runs/{runId}/outputs/{name}"]?.get;
  assert.isDefined(operation);
  assert.strictEqual(operation?.summary, "Read a step output");
});
