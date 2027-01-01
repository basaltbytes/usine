import { configurationCodeHost } from "../../src/credentials.ts";
import { rawItemRef } from "@usine/core/item";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import {
  Environment,
  ObjectField,
  ObjectType,
  Source,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { LoopName } from "@usine/core/loop";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { PluginName, StreamName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import { CursorStore } from "@usine/engine/cursor";
import { ItemProjectionReader, ItemProjectionWriter } from "@usine/engine/item-projection";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { definePlugin, type Plugin, type PluginError } from "@usine/plugin";
import type { Host } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import type { MessageDeclaration } from "@usine/plugin/message";
import { Sources, type TriggerSource } from "@usine/plugin/source";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientError } from "effect/http";
import type { HostServiceEntry } from "../../src/plugins/host/services.ts";
import { HostServices } from "../../src/plugins/host/services.ts";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import type { AnyPlugin } from "../../src/plugins/registry.ts";
import { emptyOutbox } from "../support/sources.ts";
import { bundledRegistry, loadedBundled } from "../support/registry.ts";
import { PluginOperations } from "../../src/plugins/operations/operations.ts";
import { PluginSettingsChecks } from "../../src/plugins/settings-check/settings-check.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { intakeLayer, unusedRunEngine } from "../support/intake.ts";
import {
  emptyCycleBudgets,
  loopControlLayer,
  memoryCursorStore,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
} from "../support/polling.ts";

export const repository = RepositoryName.make("acme/demo");

/** A stream named `name` of a test plugin, whose pings have a `message`. */
export const pingStream = (name = "test.ping"): StreamDescriptor => ({
  name: StreamName.make(name),
  label: "ping",
  settings: Schema.Struct({}),
  settingFields: [],
  environment: Environment.make({
    types: [
      ObjectType.make({
        name: "Ping",
        fields: [ObjectField.make({ name: "message", type: TypeReference.make("string") })],
      }),
    ],
    variables: [Variable.make({ name: "item", type: TypeReference.make("Ping") })],
  }),
  condition: "required",
  repository: "source",
  subject: "none",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: [],
});

/** A catalog entry of a test plugin for a failure that names a host. */
export const unreachableMessage = (code = "test.unreachable"): MessageDeclaration => ({
  code: MessageCode.make(code),
  data: Schema.Struct({ host: Schema.String, attempts: Schema.Int }),
  title: Option.some(MessageTemplate.make("{host} is unreachable")),
  template: MessageTemplate.make(
    "usine couldn't reach {host} after {attempts, plural, one {# attempt} other {# attempts}}.",
  ),
});

/** A source of `streams` that does `run` and answers every handler. */
export const testSource = (
  streams: ReadonlyArray<StreamName>,
  run: TriggerSource["run"] = () => Effect.never,
  overrides: Partial<TriggerSource> = {},
): TriggerSource => ({
  describe: (key) => rawItemRef(key),
  streams,
  run,
  current: Option.none(),
  labels: Option.none(),
  approval: Option.none(),
  refresh: () => Effect.void,
  delivered: Option.none(),
  ...overrides,
});

/**
 * What a test plugin overrides: any field, and a layer that provides at least its `Sources`. The
 * plugin's operations are those of `layer`, or none.
 */
export type TestPluginOverrides<Uses, Facts> = Partial<
  Omit<Plugin<unknown, Uses, Facts>, "layer">
> & {
  readonly layer?: Layer.Layer<Sources, PluginError, Host<unknown> | Uses>;
};

/** A test plugin named `name` with the `test.ping` stream, whose layer provides `source`. */
export const testPlugin = <Uses = never, Facts = never>(
  name: string,
  { layer, ...overrides }: TestPluginOverrides<Uses, Facts> = {},
): Plugin<unknown, Uses, Facts> =>
  definePlugin<unknown, Uses, Facts>({
    name: PluginName.make(name),
    settings: Schema.Struct({}),
    secrets: [],
    egress: [],
    uses: [],
    streams: [pingStream(`${name}.ping`)],
    factoryEvents: [],
    messages: [unreachableMessage(`${name}.unreachable`)],
    webhook: Option.none(),
    operations: [],
    checkSettings: Option.none(),
    // The handlers of `layer` take the place of the empty `Operations`.
    layer: Layer.merge(
      Operations.none,
      layer ??
        Layer.succeed(Sources, {
          source: Option.some(testSource([StreamName.make(`${name}.ping`)])),
        }),
    ),
    ...overrides,
  });

const agent = AgentFile.make({
  name: AgentName.make("responder"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Answer the ping."),
});

/** A loop named `pong` on `stream` for every ping. */
export const pongLoop = (stream: StreamName) =>
  LoopFile.make({
    name: LoopName.make("pong"),
    trigger: Trigger.make({ on: stream, if: Source.make("true") }),
    selector: Option.none(),
    approval: "none",
    step: StepName.make("run"),
    agent: agent.name,
    body: PromptTemplate.make("Answer {{ item.message }}."),
  });

/** An instance that registers `repository` and runs `loops`. */
export const instanceWith = (loops: ReadonlyArray<LoopFile>) =>
  Effect.map(
    Schema.decodeEffect(UsineConfig)({ version: 1, repos: [{ name: repository }] }),
    (config) =>
      LoadedInstance.make({
        config,
        agents: [agent],
        invalidAgents: [],
        loops,
        quarantinedLoops: [],
        warnings: [],
      }),
  );

const unreachable = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "No network in tests" }),
    }),
  ),
);

/** What a supervised test runtime records. */
export interface Recorded {
  readonly submitted: ReadonlyArray<Submission>;
}

/**
 * Provides the registry of `plugins`, the supervisor and the sources' handlers, over an engine that
 * records each submission, in-memory cursors, the CEL engine and the parser, `instance`, the
 * optional host services `services`, and `http`, which by default fails every request.
 */
export const supervisedRuntime = (
  plugins: ReadonlyArray<AnyPlugin>,
  instance: LoadedInstance,
  services: ReadonlyArray<HostServiceEntry> = [],
  http: Layer.Layer<HttpClient.HttpClient> = Layer.succeed(HttpClient.HttpClient, unreachable),
  settings: Layer.Layer<PluginSettingsSource> = PluginSettingsSource.empty,
) => {
  const submitted: Array<Submission> = [];
  const runs = unusedRunEngine({
    submit: (submission) =>
      Effect.sync(() => {
        submitted.push(submission);
        return Claimed.make({
          eventId: submission.event.id,
          runId: RunId.make(`run-${submitted.length}`),
        });
      }),
  });
  const registry = bundledRegistry(plugins).pipe(Layer.provideMerge(HostServices.layer(services)));
  const parser = ConfigParser.layer.pipe(Layer.provideMerge(MarcbachmannCelLayer));
  const intakes = intakeLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CycleBudgets)(emptyCycleBudgets),
        Layer.succeed(RunEngine)(runs),
        Layer.succeed(ItemProjectionWriter)({
          upsert: () => Effect.succeed(true),
          markGone: () => Effect.succeed(true),
        }),
        Layer.succeed(ItemProjectionReader)({
          get: () => Effect.succeedNone,
          list: () => Effect.succeed([]),
          target: (id) => Effect.succeed({ kind: "item", id }),
          unsettled: () => Effect.succeed([]),
        }),
        repositoryLabelProjectionReaderLayer,
        repositoryLabelProjectionWriterLayer,
        parser,
      ),
    ),
  );
  const layer = Layer.merge(PluginSupervisor.layer, PluginOperations.layer).pipe(
    Layer.provideMerge(TriggerSources.layer),
    Layer.provideMerge(PluginSettingsChecks.layer),
    Layer.provideMerge(intakes),
    Layer.provideMerge(configurationCodeHost),
    Layer.provideMerge(registry),
    Layer.provide(
      Layer.mergeAll(
        settings,
        emptyOutbox,
        loadedBundled(plugins),
        Layer.succeed(CursorStore)(memoryCursorStore().store),
        http,
        fixedInstanceLayer(instance),
        loopControlLayer(),
      ),
    ),
  );
  return { layer, recorded: { submitted } satisfies Recorded };
};
