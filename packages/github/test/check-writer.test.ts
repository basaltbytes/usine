import { jsonKey } from "@usine/core/json-key";
import { assert, it } from "@effect/vitest";
import { CheckRunId, CheckRunName } from "@usine/core/check-run";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { CheckRunReport, GitHubCheckWriter } from "../src/check-writer.ts";
import { head, identityLayer, json, repository } from "./checks/support.ts";

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: Schema.Json;
}

const writerWith = (sent: Array<Sent>, respond: () => Response) =>
  GitHubCheckWriter.layer.pipe(
    Layer.provide(identityLayer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
            const body = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
              new TextDecoder().decode(bytes),
            ).pipe(Effect.orDie);
            sent.push({ method: request.method, url: request.url, body });
            return HttpClientResponse.fromWeb(request, respond());
          }),
        ),
      ),
    ),
  );

const report = (state: CheckRunReport["state"]) =>
  CheckRunReport.make({
    state,
    title: "Walkthrough",
    summary: "The walkthrough is ready.",
    detailsUrl: Option.some(new URL("https://usine.example/projects/usine/tasks/815")),
  });

it.effect("creates a check run on the head and returns its ID", () => {
  const sent: Array<Sent> = [];
  return Effect.gen(function* () {
    const writer = yield* GitHubCheckWriter;
    const id = yield* writer.create(
      repository,
      head,
      CheckRunName.make("usine/walkthrough"),
      report("in_progress"),
    );
    assert.strictEqual(id, 9);
    const [request] = sent;
    assert.strictEqual(request?.method, "POST");
    assert.strictEqual(request?.url, "https://api.github.com/repos/basaltbytes/usine/check-runs");
    assert.deepInclude(request?.body, {
      name: "usine/walkthrough",
      head_sha: head,
      status: "in_progress",
      details_url: "https://usine.example/projects/usine/tasks/815",
      output: { title: "Walkthrough", summary: "The walkthrough is ready." },
    });
  }).pipe(Effect.provide(writerWith(sent, () => json({ id: 9 }))));
});

it.effect("completes a check run with its conclusion", () => {
  const sent: Array<Sent> = [];
  return Effect.gen(function* () {
    const writer = yield* GitHubCheckWriter;
    yield* writer.update(repository, CheckRunId.make(9), report("cancelled"));
    const [request] = sent;
    assert.strictEqual(request?.method, "PATCH");
    assert.strictEqual(request?.url, "https://api.github.com/repos/basaltbytes/usine/check-runs/9");
    assert.deepInclude(request?.body, { status: "completed", conclusion: "cancelled" });
  }).pipe(Effect.provide(writerWith(sent, () => json({ id: 9 }))));
});

it.effect("fails with GitHub's refusal when the installation withholds checks: write", () =>
  Effect.gen(function* () {
    const writer = yield* GitHubCheckWriter;
    const failure = yield* writer
      .update(repository, CheckRunId.make(9), report("success"))
      .pipe(Effect.flip);
    assert.strictEqual(failure._tag, "GitHubApiError");
  }).pipe(
    Effect.provide(
      writerWith(
        [],
        () =>
          new Response(jsonKey({ message: "Resource not accessible by integration" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      ),
    ),
  ),
);
