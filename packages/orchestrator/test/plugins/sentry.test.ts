import { assert, it } from "@effect/vitest";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import {
  administratorPermissions,
  InstanceScope,
  PermissionGrant,
  RequestPermissions,
} from "@usine/core/access";
import { Source } from "@usine/core/expression";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { OperationName, StreamName } from "@usine/core/plugin";
import { TriggerCondition } from "@usine/engine/trigger-condition";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import sentry from "@usine/plugin-sentry";
import { ConfigProvider, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { CiFixRecheck } from "../../src/ci/fix-recheck.ts";
import { partitionNeeds } from "../../src/operator/attention.ts";
import { sourceFailureNeeds } from "../../src/operator/source-failures.ts";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { loadedOperations, PluginOperations } from "../../src/plugins/operations/operations.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { triggerConditionLayer } from "../../src/trigger-condition.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { parsedLoop } from "../support/loop-labels.ts";
import { itemProjectionReaderLayer } from "../support/polling.ts";
import { sentryIssue } from "../support/sentry.ts";
import { instanceWith, pongLoop, repository, supervisedRuntime } from "./support.ts";

const settings = {
  settings: { organization: "acme", projects: ["api"], poll_minutes: 1 },
  secrets: { token: "SENTRY_AUTH_TOKEN" },
};
const credentials = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ SENTRY_AUTH_TOKEN: "test-token" }),
);
const runtime = (loops: LoopFile[], client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const instance = yield* instanceWith(loops);
    const { layer, recorded } = supervisedRuntime(
      [sentry],
      instance,
      [],
      Layer.succeed(HttpClient.HttpClient, client),
      Layer.succeed(PluginSettingsSource, {
        settings: () => Effect.succeed(settings),
        changes: () => Stream.concat(Stream.make(settings), Stream.never),
      }),
    );
    const services = triggerConditionLayer.pipe(
      Layer.provideMerge(layer),
      Layer.provide([
        fixedInstanceLayer(instance),
        MarcbachmannCelLayer,
        itemProjectionReaderLayer,
        Layer.succeed(CiFixRecheck)({ recheck: () => Effect.die("unexpected CI fix") }),
      ]),
    );
    return { services, recorded };
  });
const start = Effect.gen(function* () {
  yield* Effect.forkScoped((yield* PluginSupervisor).run);
  const sources = yield* TriggerSources;
  yield* sources.attachedChanges.pipe(
    Stream.filter((names) => names.has(sentry.name)),
    Stream.runHead,
  );
  yield* TestClock.adjust("1 second");
});

it.effect(
  "offers one token need, refuses a non-admin before sending a request and clears on admin recheck",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      let status = 401;
      const { services } = yield* runtime(
        [],
        HttpClient.make((request) =>
          Effect.sync(() => {
            calls++;
            return HttpClientResponse.fromWeb(request, Response.json([], { status }));
          }),
        ),
      );
      yield* Effect.gen(function* () {
        yield* start;
        const operations = yield* PluginOperations;
        const failures = yield* SourceFailures;
        const reports = yield* failures.current;
        const { needsYou } = partitionNeeds(
          sourceFailureNeeds(reports),
          [],
          [],
          loadedOperations(Option.some(operations)),
        );
        assert.strictEqual(needsYou.length, 1);
        const [need] = needsYou;
        assert(need?._tag === "SourceFailureNeed");
        assert.strictEqual(need.failure.code, "sentry.token_refused");
        const recheck = OperationName.make("sentry.recheck");
        assert.deepStrictEqual(
          need.notice.actions.map((action) =>
            action._tag === "Operation" ? action.operation : action._tag,
          ),
          ["Open", recheck],
        );
        const call = operations.call(recheck, {}, Option.none(), {
          login: OperatorLogin.make("operator"),
          token: Option.none(),
        });
        const before = calls;
        const refused = yield* call.pipe(
          Effect.provideService(RequestPermissions, [
            PermissionGrant.make({ permission: "operate", scope: InstanceScope.make() }),
          ]),
          Effect.flip,
        );
        assert.strictEqual(refused._tag, "AccessDenied");
        assert.strictEqual(calls, before);
        const admin = call.pipe(
          Effect.provideService(RequestPermissions, administratorPermissions),
        );
        const failed = yield* Effect.flip(admin);
        assert(failed._tag === "OperationCallRefused");
        assert.strictEqual(failed.code, "sentry.recheck_failed");
        status = 200;
        const answer = yield* admin;
        assert.strictEqual(answer.code, "sentry.recheck_passed");
        const current = yield* failures.current;
        assert.deepStrictEqual(current, []);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(credentials)),
);

const stream = StreamName.make("sentry.issue");
const loop = (name: string, condition: string) =>
  LoopFile.make({
    ...pongLoop(stream),
    name: LoopName.make(name),
    repository: Option.some(repository),
    trigger: Trigger.make({ on: stream, if: Source.make(condition) }),
    body: PromptTemplate.make("Investigate {{ item.title }}."),
  });

it.effect(
  "checks a queued issue during a stalled poll and admits only the first episode to a new-only loop",
  () =>
    Effect.gen(function* () {
      const issue = sentryIssue();
      let listed = false;
      let stalled = false;
      let blocked = false;
      const { services, recorded } = yield* runtime(
        [loop("all", 'item.status == "unresolved"'), loop("first", 'item.substatus == "new"')],
        HttpClient.make((request, url) =>
          Effect.suspend(() => {
            const byId = url.pathname.endsWith("/1/");
            if (!byId && stalled) {
              blocked = true;
              return Effect.never;
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(byId ? issue : listed ? [issue] : []),
              ),
            );
          }),
        ),
      );
      yield* Effect.gen(function* () {
        yield* start;
        listed = true;
        yield* TestClock.adjust("1 minute");
        const queued = recorded.submitted.find(({ loop }) => loop === "all");
        assert(queued !== undefined);
        stalled = true;
        yield* TestClock.adjust("1 minute");
        assert.isTrue(blocked);
        issue.status = "resolved";
        const condition = yield* TriggerCondition;
        const check = yield* Effect.forkScoped(condition.recheck(queued));
        yield* TestClock.adjust("5 seconds");
        const result = yield* Fiber.join(check);
        assert.strictEqual(result._tag, "NoLongerMatches");
        issue.status = "unresolved";
        issue.substatus = "regressed";
        const stale = yield* condition.recheck(queued);
        assert.strictEqual(stale._tag, "NoLongerMatches");
        stalled = false;
        yield* TestClock.adjust("70 seconds");
        issue.substatus = "escalating";
        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual(
          recorded.submitted.map(({ loop, event }) => {
            assert(Schema.is(Schema.JsonObject)(event.payload));
            return [loop, event.payload.episode];
          }),
          [
            ["all", 0],
            ["first", 0],
            ["all", 1],
            ["all", 2],
          ],
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(credentials)),
);

it.effect("tells the agent that usine labels the issues it opens, and nothing about the item", () =>
  Effect.gen(function* () {
    const opened = yield* parsedLoop(
      "opened",
      `---
trigger: { on: sentry.issue, if: 'true' }
repository: ${repository}
agent: responder
outcomes: { real: { when: You opened an issue for a defect. } }
effects:
  - use: github.labels
    on: [outcome.real]
    with: { target: opened_issue, add: [ready-for-agent] }
---
Investigate {{ item.title }}.`,
    );
    let listed = false;
    const { services, recorded } = yield* runtime(
      [opened],
      HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(request, Response.json(listed ? [sentryIssue()] : [])),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* start;
      listed = true;
      yield* TestClock.adjust("1 minute");
      const task = recorded.submitted[0]?.task ?? "";
      assert.include(task, "Don't add a label to an issue that you open: usine adds them.");
      assert.notInclude(task, "this issue or pull request");
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(credentials)),
);
