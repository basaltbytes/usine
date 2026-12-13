import { assert, it } from "@effect/vitest";
import {
  Sources,
  LoopName,
  CycleGeneration,
  RepositoryName,
  sourceItemKey,
  type Observation,
  type SourceContext,
  type SubscribedLoop,
} from "@usine/plugin/source";
import { TestHost, testLayer } from "@usine/plugin/testing";
import { DateTime, Effect, Option, Queue, type Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { sentry, stream, token } from "../src/model.ts";
import plugin from "../src/plugin.ts";

const issue = (id: string, firstSeen = "1969-12-31T23:59:59Z") => ({
  id,
  shortId: "API-" + id,
  title: "Exception",
  level: "error",
  status: "unresolved",
  substatus: "new",
  count: "1",
  userCount: 1,
  project: { slug: "api", id: "1", name: "API", platform: "node" },
  permalink: "https://sentry.io/issues/" + id + "/",
  firstSeen,
  lastSeen: "1970-01-01T00:00:00Z",
});
const loop = (backfill: boolean): SubscribedLoop => ({
  name: LoopName.make(backfill ? "catchup" : "triage"),
  stream,
  backfill,
  since: DateTime.makeUnsafe(0),
  label: [],
  without: [],
  repositories: [],
  key: "key",
  settings: {},
});
it.effect(
  "baselines old issues, catches up once, and counts transitions even without deliveries",
  () => {
    const backlog = [{ ...issue("1"), substatus: "regressed" }, issue("2"), issue("3")];
    let more = false;
    const requests: string[] = [];
    const host = testLayer(plugin, {
      settings: {
        organization: "acme",
        projects: ["api"],
        pollMinutes: 1,
        baseUrl: "https://sentry.io",
      },
      secrets: new Map([[token, "secret"]]),
      http: HttpClient.make((request, url) =>
        Effect.sync(() => {
          requests.push(url.pathname);
          const id = url.pathname.split("/").at(-2);
          const data =
            id === "issues"
              ? [
                  { ...issue("8"), status: "reprocessing" },
                  ...backlog.filter((item) => item.status === "unresolved"),
                ]
              : id === "9"
                ? { ...issue(id), status: "pending_deletion" }
                : backlog.find((item) => item.id === id);
          return HttpClientResponse.fromWeb(
            request,
            Response.json(data ?? {}, {
              status: data !== undefined ? 200 : 404,
              headers:
                more && id === "issues" && !url.searchParams.has("cursor")
                  ? { Link: '<next>; rel="next"; results="true"; cursor="older"' }
                  : {},
            }),
          );
        }),
      ),
    });
    return Effect.gen(function* () {
      const { source } = yield* Sources;
      assert(Option.isSome(source));
      const { run, current, delivered } = source.value;
      assert(Option.isSome(current) && Option.isSome(delivered));
      const ready = yield* Queue.unbounded<void>();
      const observations: Observation[] = [];
      const projections = new Map<string, Schema.JsonObject>();
      const refresh: string[] = ["9"];
      const loops: SubscribedLoop[] = [];
      const context: SourceContext = {
        subscriptions: Effect.sync(() => ({ loops, repositories: [] })),
        changed: Queue.offer(ready, undefined).pipe(Effect.andThen(Effect.never)),
        intake: {
          generation: () => Effect.succeed(CycleGeneration.make(0)),
          observe: (observation) =>
            Effect.sync(() => {
              observations.push(observation);
              projections.set(observation.item, observation.payload);
              return { submissions: [], revokedRuns: 0, failures: [] };
            }),
          gone: () => Effect.void,
          previous: (item) => Effect.succeed(Option.fromUndefinedOr(projections.get(item))),
          unsettled: () =>
            Effect.succeed(
              refresh.map((id) => ({ itemKey: sourceItemKey(sentry, ["acme", id]), payload: {} })),
            ),
          resets: Effect.succeed([]),
          acknowledge: () => Effect.void,
          labelCatalog: () => Effect.void,
          completed: () => Effect.void,
          signal: () => Effect.void,
        },
      };
      yield* Effect.forkScoped(run(context));
      yield* Queue.take(ready);
      assert.deepStrictEqual(requests, []);
      const poll = Effect.gen(function* () {
        observations.length = 0;
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(ready);
        return observations.filter((o) => Option.exists(o.loops, (names) => names.length > 0));
      });
      loops.push(loop(false));
      const baseline = yield* poll;
      assert.deepStrictEqual(baseline, []);
      assert.strictEqual(observations.length, 3);
      const failures = yield* (yield* TestHost).failures;
      assert.deepStrictEqual(failures, [[]]);
      loops.push(loop(true));
      const caught = yield* poll;
      assert.deepStrictEqual(
        caught.map((o) => Option.getOrThrow(o.loops)),
        [[loop(true).name], [loop(true).name], [loop(true).name]],
      );
      const again = yield* poll;
      assert.deepStrictEqual(again, []);
      const fourth = issue("4", "1970-01-01T00:00:01Z");
      backlog.unshift(fourth);
      const first = yield* poll;
      assert.deepStrictEqual(
        first.map((o) => o.fingerprint),
        [["acme", "4", 0]],
      );
      Object.assign(fourth, { count: "100", userCount: 20, lastSeen: "1970-01-01T00:00:02Z" });
      const next = yield* poll;
      assert.deepStrictEqual(
        next.map((o) => o.fingerprint),
        [["acme", "4", 0]],
      );
      const item = {
        item: sourceItemKey(sentry, ["acme", "4"]),
        repository: RepositoryName.make("acme/api"),
        stream,
        observedAt: DateTime.makeUnsafe(0),
        payload: {},
      };
      for (const [status, substatus, comeback, episode] of [
        ["resolved", null, "regressed", 1],
        ["ignored", "archived_until_escalating", "escalating", 2],
      ] as const) {
        const host = yield* TestHost;
        const queued = { ...item, payload: projections.get(item.item) ?? {} };
        const before = yield* host.cursors;
        Object.assign(fourth, { status, substatus });
        const read = yield* current.value(item);
        assert(read._tag === "Present");
        assert.strictEqual(read.payload.status, status);
        const afterRead = yield* host.cursors;
        assert.deepStrictEqual(afterRead, before);
        refresh.push("4");
        yield* poll;
        refresh.pop();
        assert.isFalse([...(yield* host.cursors).keys()].some((key) => key === "episode:acme:4"));
        Object.assign(fourth, { status: "unresolved", substatus: comeback });
        const prior = yield* host.cursors;
        assert.strictEqual((yield* current.value(queued))._tag, "Superseded");
        const afterRegression = yield* host.cursors;
        assert.deepStrictEqual(afterRegression, prior);
        const changed = yield* poll;
        const old = yield* current.value(queued);
        assert.strictEqual(old._tag, "Superseded");
        const latest = yield* current.value({ ...item, payload: projections.get(item.item) ?? {} });
        assert(latest._tag === "Present");
        assert.strictEqual(latest.payload.episode, episode);
        assert.deepStrictEqual(
          changed.map((o) => o.fingerprint),
          [["acme", "4", episode]],
        );
      }
      more = true;
      const pages = () => requests.filter((path) => path.endsWith("/issues/")).length;
      const before = pages();
      const fifth = { ...issue("5"), substatus: "regressed", lastSeen: fourth.lastSeen };
      backlog.unshift(fifth);
      const changed = yield* poll;
      assert.deepStrictEqual(
        changed.map((o) => o.fingerprint),
        [
          ["acme", "5", 0],
          ["acme", "4", 2],
        ],
      );
      assert.strictEqual(pages() - before, 1);
      const count = requests.length;
      yield* delivered.value({
        body: new Uint8Array(),
        headers: { "sentry-hook-resource": "error" },
        receivedAt: yield* DateTime.now,
      });
      yield* Effect.yieldNow;
      assert.strictEqual(requests.length, count);
      backlog.splice(backlog.indexOf(fourth), 1);
      const host = yield* TestHost;
      const cursors = yield* host.cursors;
      const gone = yield* current.value(item);
      const afterGone = yield* host.cursors;
      assert.deepStrictEqual(afterGone, cursors);
      assert.strictEqual(gone._tag, "Gone");
      assert(requests.every((path) => path.startsWith("/api/0/organizations/acme/issues/")));
    }).pipe(Effect.provide(host));
  },
);
