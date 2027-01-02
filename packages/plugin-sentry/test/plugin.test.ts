import { assert, it } from "@effect/vitest";
import { manifestJson } from "@usine/plugin/manifest";
import { Operations, OperatorLogin } from "@usine/plugin/operation";
import { Preflight } from "@usine/plugin/preflight";
import { TestHost, checkReportedCodes, testLayer } from "@usine/plugin/testing";
import { Effect, Fiber, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { SentryClient } from "../src/client.ts";
import { checkSettings, recheck } from "../src/messages.ts";
import { Settings, token } from "../src/model.ts";
import plugin from "../src/plugin.ts";

const host = (respond: (url: URL) => Response | "hang") =>
  testLayer(plugin, {
    settings: {
      organization: "acme",
      projects: ["api", "web"],
      pollMinutes: 5,
      baseUrl: "https://sentry.io",
    },
    secrets: new Map([[token, "secret"]]),
    http: HttpClient.make((request, url) =>
      Effect.suspend(() => {
        assert.strictEqual(request.headers.authorization, "Bearer secret");
        assert.strictEqual(url.pathname, "/api/0/organizations/acme/issues/");
        const response = respond(url);
        return response === "hang"
          ? Effect.never
          : Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
    ),
  });
it.effect("declares only documented tools and checks access to each project", () =>
  Effect.gen(function* () {
    const manifest = yield* manifestJson(plugin);
    assert.deepStrictEqual(
      manifest.tools?.map((tool) => tool.name),
      [
        "sentry.get_issue",
        "sentry.list_events",
        "sentry.get_event",
        "sentry.archive",
        "sentry.resolve",
      ],
    );
    const defaults = yield* Schema.decodeEffect(Settings)({
      organization: "acme",
      projects: ["api"],
    });
    assert.strictEqual(defaults.baseUrl, "https://sentry.io");
    assert.strictEqual(defaults.pollMinutes, 5);
    for (const status of [401, 429, 500, 404]) {
      const problems = yield* checkSettings.pipe(
        Effect.provide(
          host((url) =>
            Response.json([], { status: url.searchParams.get("project") === "web" ? status : 200 }),
          ),
        ),
      );
      assert.deepStrictEqual(
        problems.map((p) => [p.code, p.path]),
        status === 404 ? [["sentry.project_unreadable", ["projects", 1]]] : [],
      );
    }
  }),
);
it.effect("serves the default that each unset setting takes", () =>
  Effect.gen(function* () {
    const { settings } = yield* manifestJson(plugin);
    const { properties } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        properties: Schema.Record(
          Schema.String,
          Schema.Struct({ default: Schema.optionalKey(Schema.Json) }),
        ),
      }),
    )(settings);
    const unset = yield* Schema.decodeEffect(Settings)({
      organization: "acme",
      projects: ["api"],
    });
    assert.deepStrictEqual(properties, {
      organization: {},
      projects: {},
      poll_minutes: { default: unset.pollMinutes },
      base_url: { default: unset.baseUrl },
    });
  }),
);
it.effect("offers both token repairs and clears the failure on a successful recheck", () => {
  let status = 401;
  return Effect.gen(function* () {
    const check = yield* Preflight;
    assert(Option.isSome(check.check));
    const result = yield* check.check.value;
    assert.strictEqual(result._tag, "Degraded");
    const recorded = yield* TestHost;
    const reports = yield* recorded.failures;
    assert.deepStrictEqual(reports, []);
    assert(result._tag === "Degraded");
    assert.deepStrictEqual(
      result.findings[0].source?.repairs.map((repair) => repair._tag),
      ["Open", "Operation"],
    );
    const handler = (yield* Operations).handlers.get(recheck);
    assert(handler !== undefined);
    const call = handler.run({
      operation: recheck,
      parameters: {},
      repository: Option.none(),
      caller: { login: OperatorLogin.make("operator"), token: Option.none() },
    });
    const refused = yield* Effect.flip(call);
    assert.strictEqual(refused.code, "sentry.recheck_failed");
    assert.deepStrictEqual(refused.data, { status: 401 });
    status = 200;
    const passed = yield* call;
    assert.strictEqual(passed.code, "sentry.recheck_passed");
    assert.deepStrictEqual((yield* recorded.failures).at(-1), []);
    yield* checkReportedCodes(plugin);
  }).pipe(Effect.provide(host(() => Response.json([], { status }))));
});
it.effect("retries the same page at the reset time", () => {
  const requests: string[] = [];
  return Effect.gen(function* () {
    const client = yield* SentryClient;
    const next = yield* client.page("abc").pipe(Effect.forkScoped);
    yield* TestClock.adjust("9 seconds");
    assert.strictEqual(requests.length, 1);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(requests, [requests[0], requests[0]]);
    const page = yield* Fiber.join(next);
    assert.strictEqual(page.next, "def");
  }).pipe(
    Effect.provide(
      SentryClient.layer.pipe(
        Layer.provide(
          host((url) => {
            requests.push(url.href);
            return requests.length === 1
              ? Response.json([], { status: 429, headers: { "X-Sentry-Rate-Limit-Reset": "10" } })
              : Response.json([], {
                  headers: { Link: '<next>; rel="next"; results="true"; cursor="def"' },
                });
          }),
        ),
      ),
    ),
  );
});

it.effect("lets a save through at eight seconds and fails a hung read at fifteen", () =>
  Effect.gen(function* () {
    const client = yield* SentryClient;
    const save = yield* Effect.forkScoped(checkSettings);
    const read = yield* client.page().pipe(Effect.flip, Effect.forkScoped);
    yield* TestClock.adjust("7999 millis");
    assert.isUndefined(save.pollUnsafe());
    yield* TestClock.adjust("1 milli");
    assert.isDefined(save.pollUnsafe());
    const problems = yield* Fiber.join(save);
    assert.deepStrictEqual(problems, []);
    yield* TestClock.adjust("6999 millis");
    assert.isUndefined(read.pollUnsafe());
    yield* TestClock.adjust("1 milli");
    assert.isDefined(read.pollUnsafe());
    assert.strictEqual((yield* Fiber.join(read)).status, 0);
  }).pipe(Effect.provide(SentryClient.layer.pipe(Layer.provideMerge(host(() => "hang"))))),
);

it.effect("backs off for a stale reset time and stops after three rate-limit retries", () => {
  let attempts = 0;
  return Effect.gen(function* () {
    const client = yield* SentryClient;
    const read = yield* client.page().pipe(Effect.flip, Effect.forkScoped);
    yield* TestClock.adjust("59 seconds");
    assert.strictEqual(attempts, 1);
    yield* TestClock.adjust("121 seconds");
    assert.strictEqual(attempts, 4);
    assert.isDefined(read.pollUnsafe());
    assert.strictEqual((yield* Fiber.join(read)).status, 429);
  }).pipe(
    Effect.provide(
      SentryClient.layer.pipe(
        Layer.provide(
          host(() => {
            attempts++;
            return Response.json([], {
              status: 429,
              headers: { "X-Sentry-Rate-Limit-Reset": "0" },
            });
          }),
        ),
      ),
    ),
  );
});
