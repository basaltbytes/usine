import { CodeHost } from "@usine/executor";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { StreamCatalog } from "@usine/config/stream";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { Source } from "@usine/core/expression";
import { runStream } from "@usine/core/factory-event";
import { ItemKey, ItemRef, rawItemRef, sourceItemKey } from "@usine/core/item";
import { GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import { PluginName, StreamName } from "@usine/core/plugin";
import { PullRequestSize } from "@usine/core/pull-request";
import { CommitSha, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalLabel } from "@usine/core/run/approval";
import { StepName } from "@usine/core/step";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { itemReferenceFor } from "../../src/operator/item/reference.ts";
import { itemProjectionReaderLayer } from "../support/polling.ts";
import { Submission } from "@usine/engine/engine";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { PluginError } from "@usine/plugin";
import { type ApprovalNotes, Sources, type SubscribedLoop } from "@usine/plugin/source";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { noApprovalNotes } from "../../src/approval.ts";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { positionFor } from "../../src/scheduler/position.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import {
  instanceWith,
  pingStream,
  pongLoop,
  repository,
  supervisedRuntime,
  testPlugin,
  testSource,
} from "./support.ts";

/** Lets the forked plugins run until each waits on something. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
});

const ticketStream = StreamName.make("ticket.opened");

const Ticket = Schema.Struct({ tags: Schema.Array(GitHubLabelName) });

/**
 * A plugin whose `ticket.opened` tickets have labels, read from their `tags`, and whose approval
 * handler notes the loop and policy it was asked about.
 */
const ticketPlugin = testPlugin("ticket", {
  streams: [{ ...pingStream(ticketStream), labels: true }],
  layer: Layer.succeed(Sources, {
    source: Option.some(
      testSource([ticketStream], () => Effect.never, {
        labels: Option.some((_stream, payload) =>
          Schema.decodeUnknownEffect(Ticket)(payload).pipe(
            Effect.mapBoth({
              onSuccess: ({ tags }) => tags,
              onFailure: () => InvalidItemLabelsError.make({ message: "A ticket has tags" }),
            }),
          ),
        ),
        approval: Option.some((loop, policy) => ({
          required: Option.none(),
          labels: [ApprovalLabel.make({ label: policy, actor: loop.name, actorType: null })],
          askLabel: Option.some<string>(policy),
        })),
      }),
    ),
  }),
});

/** A plugin whose layer never builds, so it never runs. */
const downPlugin = testPlugin("down", {
  layer: Layer.effect(Sources, Effect.fail(PluginError.make({ message: "The tool is down" }))),
});

/** A plugin whose source has no `pullRequest` handler. */
const unsizedPlugin = testPlugin("unsized");

const subscribedOn = (stream: StreamName): SubscribedLoop => ({
  name: pongLoop(stream).name,
  stream,
  settings: {},
  label: [],
  without: [],
  repositories: [repository],
  key: stream,
  backfill: false,
  since: DateTime.makeUnsafe(0),
});

describe("TriggerSources.describe", () => {
  it.effect("falls back to the raw key and reports a broken description until it recovers", () =>
    Effect.gen(function* () {
      const name = PluginName.make("ticket");
      const key = sourceItemKey(name, [7]);
      const raw = rawItemRef(key, name, ticketStream);
      const valid = ItemRef.make({ ...raw, label: "Ticket 7" });
      let answer = () => valid;
      const plugin = testPlugin(name, {
        streams: [pingStream(ticketStream)],
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([ticketStream], () => Effect.never, {
              describe: () => answer(),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const describeItem = yield* itemReferenceFor;
        const reader = yield* ItemProjectionReader;
        const failures = SourceFailures.use(({ current }) => current);
        for (const broken of [
          () => {
            throw new Error("Unknown payload");
          },
          () => Object.assign(ItemRef.make({ ...valid }), { label: "" }),
          () => ItemRef.make({ ...valid, key: sourceItemKey(name, [8]) }),
          () => ItemRef.make({ ...valid, source: PluginName.make("other") }),
          () => ItemRef.make({ ...valid, stream: StreamName.make("ticket.closed") }),
        ]) {
          answer = broken;
          const fallback = yield* describeItem(reader, key, ticketStream);
          assert.deepStrictEqual(fallback, raw);
          yield* settle;
          assert.deepStrictEqual(
            (yield* failures).map(({ plugin, failure }) => [plugin, failure.key, failure.code]),
            [[name, "supervisor:handler:describe", "usine.plugin_handler_failed"]],
          );
          answer = () => valid;
          const recovered = yield* describeItem(reader, key, ticketStream);
          assert.deepStrictEqual(recovered, valid);
          yield* settle;
          const current = yield* failures;
          assert.deepStrictEqual(current, []);
        }
      }).pipe(Effect.provide([layer, itemProjectionReaderLayer]));
    }).pipe(Effect.scoped),
  );
});

describe("TriggerSources.pullRequest", () => {
  // Catches an invalid reading that reaches the engine, where it keeps the item's run from opening.
  it.effect("reads nothing from a broken handler and reports it until it recovers", () =>
    Effect.gen(function* () {
      const name = PluginName.make("ticket");
      const size = PullRequestSize.make({
        additions: 20,
        deletions: 3,
        changedFiles: 1,
        head: CommitSha.make("a".repeat(40)),
      });
      const unread = { latestReview: Option.none<URL>(), origin: "unknown" } as const;
      const valid = Option.some({ size, ...unread });
      // `Object.assign` returns a plain object, as a plugin in JavaScript can.
      const plain = () => Option.some({ size: Object.assign({}, size), ...unread });
      let answer = plain;
      const plugin = testPlugin(name, {
        streams: [pingStream(ticketStream)],
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([ticketStream], () => Effect.never, {
              pullRequest: () => answer(),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin, unsizedPlugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const sources = yield* TriggerSources;
        const failures = SourceFailures.use(({ current }) => current);
        assert.deepStrictEqual(sources.pullRequest(name, ticketStream, {}), valid);
        for (const broken of [
          () => {
            throw new Error("Unknown payload");
          },
          () =>
            Option.map(plain(), (reading) => ({
              ...reading,
              size: Object.assign({}, size, { additions: -1 }),
            })),
          () =>
            Option.map(plain(), (reading) => ({
              ...reading,
              size: Object.assign({}, size, { head: "main" }),
            })),
          () =>
            Option.map(plain(), (reading) =>
              Object.assign(reading, { latestReview: "https://example.com/review" }),
            ),
          () =>
            Option.map(plain(), (reading) =>
              Object.assign(reading, { latestReview: Option.some("bad url") }),
            ),
          () => Option.map(plain(), (reading) => Object.assign(reading, { latestReveiw: null })),
          () => Option.map(plain(), (reading) => Object.assign(reading, { origin: "upstream" })),
          () =>
            Option.some({
              size,
              origin: unread.origin,
              get latestReview() {
                return Option.some(new URL("bad url"));
              },
            }),
          // A plain object with a valid reading in `value`, which isn't an `Option`.
          () => Object.assign({}, plain(), { _tag: "Failure" }),
        ]) {
          answer = broken;
          assert.deepStrictEqual(sources.pullRequest(name, ticketStream, {}), Option.none());
          yield* settle;
          assert.deepStrictEqual(
            (yield* failures).map(({ plugin, failure }) => [plugin, failure.key, failure.code]),
            [[name, "supervisor:handler:pullRequest", "usine.plugin_handler_failed"]],
          );
          answer = plain;
          assert.deepStrictEqual(sources.pullRequest(name, ticketStream, {}), valid);
          yield* settle;
          const current = yield* failures;
          assert.deepStrictEqual(current, []);
        }

        const absent = sources.pullRequest(unsizedPlugin.name, StreamName.make("unsized.ping"), {});
        assert.deepStrictEqual(absent, Option.none());
        yield* settle;
        const current = yield* failures;
        assert.deepStrictEqual(current, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

describe("TriggerSources.labels", () => {
  it.effect(
    "returns labels that don't decode as the item's error, not a failure of the plugin",
    () =>
      Effect.gen(function* () {
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([ticketPlugin], instance);
        yield* Effect.gen(function* () {
          yield* Effect.forkScoped((yield* PluginSupervisor).run);
          yield* settle;
          const sources = yield* TriggerSources;
          const labels = yield* sources.labels(ticketStream, { tags: ["ready"] });
          assert.deepStrictEqual(labels, [GitHubLabelName.make("ready")]);
          const error = yield* Effect.flip(sources.labels(ticketStream, { tags: 3 }));
          assert.strictEqual(error._tag, "InvalidItemLabelsError");
          const failures = yield* SourceFailures.use(({ current }) => current);
          assert.deepStrictEqual(failures, []);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});

describe("TriggerSources.approval", () => {
  it.effect(
    "asks the source of the loop's stream, and requires approval while its plugin isn't running",
    () =>
      Effect.gen(function* () {
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([ticketPlugin, downPlugin], instance);
        yield* Effect.gen(function* () {
          yield* Effect.forkScoped((yield* PluginSupervisor).run);
          yield* settle;
          const sources = yield* TriggerSources;
          const policy = Source.make("true");
          assert.deepStrictEqual(sources.approval(subscribedOn(ticketStream), policy, {}), {
            required: Option.none(),
            labels: [ApprovalLabel.make({ label: "true", actor: "pong", actorType: null })],
            askLabel: Option.some("true"),
          });
          assert.deepStrictEqual<ApprovalNotes>(
            sources.approval(subscribedOn(StreamName.make("down.ping")), policy, {}),
            {
              required: Option.some({
                basis: "condition-error",
                error:
                  "The approval handler of the down plugin can't be called: the plugin isn't running",
              }),
              labels: [],
              askLabel: Option.none(),
            },
          );
          assert.deepStrictEqual(
            sources.approval(subscribedOn(runStream), policy, {}),
            noApprovalNotes(policy),
          );
          assert.deepStrictEqual(
            sources.approval(subscribedOn(StreamName.make("nowhere.ping")), policy, {}),
            noApprovalNotes(policy),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});

const agent = Agent.make({
  name: AgentName.make("responder"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-5.6-sol"),
    options: { effort: Effort.make("high") },
  }),
  persona: AgentPersona.make("Answer the ticket."),
});

const ticketSubmission = (payload: Schema.Json) =>
  Submission.make({
    source: Option.some(ticketPlugin.name),
    event: Event.make({
      id: EventId.make("ticket-1"),
      dedupKey: DedupKey.make("ticket-1"),
      payload,
      receivedAt: DateTime.makeUnsafe(0),
    }),
    itemKey: ItemKey.make("ticket:1"),
    loop: pongLoop(ticketStream).name,
    step: StepName.make("run"),
    approval: "none",
    repository,
    revision: RepositoryRevision.make("main"),
    task: AttemptTask.make("Answer the ticket."),
    agent,
  });

describe("WorkerScheduler.position", () => {
  it.effect(
    "places a Run in the lane that its plugin's labels handler reads, and waits for a plugin that isn't running",
    () =>
      Effect.gen(function* () {
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [
            {
              name: repository,
              lanes: [
                { name: "Triage", sources: [{ label: "triage" }] },
                { name: "Ready", sources: [{ label: "ready" }] },
              ],
            },
          ],
        });
        const loaded = yield* instanceWith([pongLoop(ticketStream)]);
        const instance = LoadedInstance.make({ ...loaded, config });
        const { layer } = supervisedRuntime([ticketPlugin], instance);
        yield* Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const expressions = yield* ExpressionEngine;
          const streams = yield* StreamCatalog;
          const sources = yield* TriggerSources;
          const codeHost = yield* CodeHost;
          const position = positionFor(instances, expressions, streams, sources, codeHost);
          const early = yield* position(RunId.make("run-0"), ticketSubmission({ tags: ["ready"] }));
          assert.deepStrictEqual(early.position.lane, Option.none());
          assert.deepStrictEqual(early.awaits, Option.some(ticketPlugin.name));
          yield* Effect.forkScoped((yield* PluginSupervisor).run);
          yield* settle;
          const ready = yield* position(RunId.make("run-1"), ticketSubmission({ tags: ["ready"] }));
          assert.deepStrictEqual(ready.position.lane, Option.some({ name: "Ready", number: 2 }));
          assert.deepStrictEqual(ready.awaits, Option.none());
          const unread = yield* position(RunId.make("run-2"), ticketSubmission({ tags: 3 }));
          assert.deepStrictEqual(unread.position.lane, Option.none());
          assert.deepStrictEqual(unread.awaits, Option.none());
        }).pipe(Effect.provide([layer, fixedInstanceLayer(instance), MarcbachmannCelLayer]));
      }).pipe(Effect.scoped),
  );
});
