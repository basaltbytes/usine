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
import { testLayer } from "@usine/plugin/testing";
import { DateTime, Effect, Option, Queue } from "effect";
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
    const backlog = ["1", "2", "3"].map((id) => issue(id));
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
              ? backlog.filter((item) => item.status === "unresolved")
              : backlog.find((item) => item.id === id);
          return HttpClientResponse.fromWeb(
            request,
            Response.json(data ?? {}, { status: data !== undefined ? 200 : 404 }),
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
      const loops: SubscribedLoop[] = [];
      const context: SourceContext = {
        subscriptions: Effect.sync(() => ({ loops, repositories: [] })),
        changed: Queue.offer(ready, undefined).pipe(Effect.andThen(Effect.never)),
        intake: {
          generation: () => Effect.succeed(CycleGeneration.make(0)),
          observe: (observation) =>
            Effect.sync(() => {
              observations.push(observation);
              return { submissions: [], revokedRuns: 0, failures: [] };
            }),
          gone: () => Effect.void,
          unsettled: () => Effect.succeed([]),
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
      };
      for (const [status, substatus, comeback, episode] of [
        ["resolved", null, "regressed", 1],
        ["ignored", "archived_until_escalating", "escalating", 2],
      ] as const) {
        Object.assign(fourth, { status, substatus });
        const read = yield* current.value(item);
        assert(read._tag === "Present");
        assert.strictEqual(read.payload.status, status);
        Object.assign(fourth, { status: "unresolved", substatus: comeback });
        const changed = yield* poll;
        assert.deepStrictEqual(
          changed.map((o) => o.fingerprint),
          [["acme", "4", episode]],
        );
      }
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
      const count = requests.length;
      yield* delivered.value({
        body: new Uint8Array(),
        headers: { "sentry-hook-resource": "error" },
        receivedAt: yield* DateTime.now,
      });
      yield* Effect.yieldNow;
      assert.strictEqual(requests.length, count);
      backlog.splice(backlog.indexOf(fourth), 1);
      const gone = yield* current.value(item);
      assert.strictEqual(gone._tag, "Gone");
      assert(requests.every((path) => path.startsWith("/api/0/organizations/acme/issues/")));
    }).pipe(Effect.provide(host));
  },
);
