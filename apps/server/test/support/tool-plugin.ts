import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { OperationName, PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { PluginSupervisor, TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { type OperationCall, OperationRefusal, Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Effect, Layer, Option, Ref, Schema, Stream } from "effect";
import {
  repository,
  testPlugin,
  unreachableMessage,
} from "../../../../packages/orchestrator/test/plugins/support.ts";

export const project = ProjectId.make("demo");
export const recheck = OperationName.make("tool.recheck");
export const refuse = OperationName.make("tool.refuse");

/** An instance whose `acme/demo` belongs to the project `demo`. */
export const toolInstance = Effect.map(
  Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }],
    projects: [{ id: project, name: "Demo", repositories: [repository] }],
  }),
  (config) =>
    LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
);

/** A catalog entry of the tool plugin. */
const entry = (code: string, template: string, data: Schema.Codec<unknown, Schema.JsonObject>) => ({
  code: MessageCode.make(code),
  data,
  title: Option.none(),
  template: MessageTemplate.make(template),
});

/** The parameters of `tool.recheck`: how many times to check, a number sent as a string. */
const RecheckParameters = Schema.Struct({ times: Schema.optionalKey(Schema.FiniteFromString) });

/**
 * A plugin with `tool.recheck`, which records each call and answers `tool.rechecked`, and
 * `tool.refuse`, which refuses with `tool.refused`; both need `operate` and run on a repository.
 */
export const toolPlugin = (calls: Ref.Ref<ReadonlyArray<OperationCall>>) =>
  testPlugin("tool", {
    messages: [
      unreachableMessage("tool.unreachable"),
      entry("tool.recheck_label", "Check again", Schema.Struct({})),
      entry(
        "tool.rechecked",
        "Checked {repository} again.",
        Schema.Struct({ repository: Schema.String }),
      ),
      entry("tool.refused", "The tool is {state}.", Schema.Struct({ state: Schema.String })),
    ],
    operations: [
      { name: recheck, parameters: RecheckParameters },
      { name: refuse, parameters: Schema.Struct({}) },
    ].map(({ name, parameters }) => ({
      name,
      label: MessageCode.make("tool.recheck_label"),
      parameters,
      permission: "operate" as const,
      scope: "repository" as const,
      confirm: false,
    })),
    layer: Layer.merge(
      Layer.succeed(Sources, { source: Option.none() }),
      Layer.succeed(Operations, {
        handlers: new Map([
          [
            recheck,
            {
              run: (call: OperationCall) =>
                Ref.update(calls, (previous) => [...previous, call]).pipe(
                  Effect.as({
                    code: MessageCode.make("tool.rechecked"),
                    data: { repository: Option.getOrElse(call.repository, () => "") },
                  }),
                ),
            },
          ],
          [
            refuse,
            {
              run: () =>
                Effect.fail(
                  OperationRefusal.make({
                    code: MessageCode.make("tool.refused"),
                    data: { state: "busy" },
                  }),
                ),
            },
          ],
        ]),
      }),
    ),
    streams: [],
  });

/** Runs the plugin supervisor in the current scope, and waits until the tool plugin runs. */
export const runToolPlugin = Effect.gen(function* () {
  const supervisor = yield* PluginSupervisor;
  yield* Effect.forkScoped(supervisor.run);
  const sources = yield* TriggerSources;
  yield* sources.attachedChanges.pipe(
    Stream.filter((attached) => attached.has(PluginName.make("tool"))),
    Stream.runHead,
  );
});
