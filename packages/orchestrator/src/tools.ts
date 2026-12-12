import type { HostTool, HostToolResult } from "@usine/agents/runtime";
import { ToolRegistry } from "@usine/config/tool";
import type { RunSpec } from "@usine/core/attempt/channel";
import { EffectKey } from "@usine/core/effect";
import { INTERRUPTED_TOOL_ACTION, type ToolEntry, toolSelection } from "@usine/core/tool";
import { ToolCalls } from "@usine/engine/effects";
import { AttemptTools } from "@usine/executor";
import { ToolCallId, ToolRefusedError, type ToolSpec, type ToolContext } from "@usine/plugin/tool";
import { Effect, Layer, Option, Predicate, Result, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { itemRefFor } from "./plugins/source/item.ts";
import { RunningSources } from "./plugins/supervisor.ts";

const error = (text: string): HostToolResult => ({ isError: true, text });
const maximum = 24_000;
const encoder = new TextEncoder();
const note = "\n[Tool result truncated at 24,000 bytes]";
const limited = (result: HostToolResult) => {
  const bytes = encoder.encode(result.text);
  if (bytes.length <= maximum) return result;
  const prefix = bytes.subarray(0, maximum - encoder.encode(note).length);
  return { ...result, text: new TextDecoder().decode(prefix, { stream: true }) + note };
};

const parameters = (spec: ToolSpec) => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(spec.parameters);
  return Object.keys(definitions).length === 0 ? schema : { ...schema, $defs: definitions };
};

export const attemptToolsLayer = Layer.effect(
  AttemptTools,
  Effect.gen(function* () {
    const registry = yield* ToolRegistry;
    const calls = yield* ToolCalls;
    const itemRef = yield* itemRefFor;
    const supervisor = yield* RunningSources;
    const random = yield* SecureRandom.SecureRandom;
    const newId = random.uuidV4();

    const prepare = Effect.fn("AttemptTools.prepare")(function* (
      spec: ToolSpec,
      input: Schema.Json,
      entry: ToolEntry,
    ) {
      yield* Effect.annotateCurrentSpan({ tool: spec.name });
      const args = yield* Schema.decodeUnknownEffect(spec.parameters)(input, {
        onExcessProperty: "error",
      });
      const invalidBounds = ToolRefusedError.make({ message: "Invalid tool bounds" });
      if (Option.isNone(spec.bounds) && !Predicate.isString(entry)) return yield* invalidBounds;
      const bounds = Option.isSome(spec.bounds)
        ? yield* Schema.decodeEffect(spec.bounds.value)(toolSelection(entry).with, {
            onExcessProperty: "error",
          }).pipe(
            Effect.asSome,
            Effect.mapError(() => invalidBounds),
          )
        : Option.none();
      return (context: Omit<ToolContext, "bounds">) =>
        supervisor
          .tool(spec, (handler) =>
            Effect.gen(function* () {
              const result = yield* handler.call(args, { ...context, bounds });
              const json = yield* Schema.encodeEffect(spec.result)(result).pipe(Effect.orDie);
              return Predicate.isString(json)
                ? json
                : yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(json).pipe(
                    Effect.orDie,
                  );
            }),
          )
          .pipe(
            Effect.match({
              onSuccess: (text) => ({ isError: false, text }),
              onFailure: (failure) => error(failure.message),
            }),
            Effect.map(limited),
          );
    });

    return Effect.fn("AttemptTools.bind")(function* (spec: RunSpec) {
      const { attemptId, toolBudget, repository, toolStream } = spec;
      yield* Effect.annotateCurrentSpan({ attemptId, toolBudget });
      const tools = spec.tools.map((entry): HostTool => {
        const { use: name } = toolSelection(entry);
        const group = name.slice(0, name.indexOf("."));
        const tool = registry.find((value) => value.name === name);
        const stopped = `The ${group} plugin isn't running`;
        const missing = (reason: string, text: string) =>
          Effect.logInfo("Refused plugin tool call", { attemptId, tool: name, reason }).pipe(
            Effect.as(error(text)),
          );
        const call: HostTool["call"] = Effect.fn("AttemptTools.call")(
          function* (input, harnessCallId, delivery) {
            const id = yield* newId;
            const callId = ToolCallId.make(id);
            const fields = { attemptId, tool: name, callId };
            yield* Effect.annotateCurrentSpan(fields);
            const refuse = (reason: string, text = reason) =>
              Effect.logInfo("Refused plugin tool call", { ...fields, reason }).pipe(
                Effect.as(limited(error(text))),
              );
            const { runId, loopName, count, itemKey } = yield* calls.count(attemptId);
            const key = EffectKey.make(
              `tool:${attemptId}:${Option.getOrElse(harnessCallId, () => callId)}`,
            );
            const replayOrRefuse = Effect.fnUntraced(function* (reason: string, text = reason) {
              const prior = yield* calls.lookup(key);
              if (Option.isNone(prior)) return yield* refuse(reason, text);
              yield* Effect.logInfo("Replayed a recorded plugin tool call", {
                ...fields,
                key,
                reason,
              });
              return prior.value;
            });
            if (count > toolBudget)
              return yield* replayOrRefuse(
                "budget exhausted",
                `This attempt has used its budget of ${toolBudget} tool calls. Finish with what you have.`,
              );
            if (tool === undefined) return yield* replayOrRefuse("plugin unavailable", stopped);
            if (tool.acts && delivery === "replayable" && Option.isNone(harnessCallId))
              return yield* refuse("An acting tool requires a tool use ID for replay");
            const prepared = yield* prepare(tool, input, entry).pipe(Effect.result);
            if (Result.isFailure(prepared)) {
              const reason = Schema.is(ToolRefusedError)(prepared.failure)
                ? "Invalid tool bounds"
                : "Invalid tool arguments";
              return yield* (tool.acts ? replayOrRefuse : refuse)(reason, prepared.failure.message);
            }
            const payload = spec.payload;
            if (!Schema.is(Schema.JsonObject)(payload))
              return yield* refuse("The event payload is not an object");
            const item = Option.flatMap(toolStream, (stream) => itemRef(stream, itemKey, payload));
            const run = { id: runId, loop: loopName, attempt: attemptId };
            const execute = prepared.success({
              run,
              item,
              workRepository: repository,
              payload,
              callId,
              harnessCallId,
            });
            if (!tool.acts) return yield* execute;
            return yield* calls.record(
              { key, tool: name, args: input, item, repository, runId, loopName, attemptId },
              execute,
            );
          },
          (effect) =>
            effect.pipe(
              Effect.catchTags({
                AttemptNotFoundError: (cause) => missing(cause._tag, "Unknown attempt"),
                RunNotFoundError: (cause) => missing(cause._tag, "Unknown run"),
                EnginePersistenceError: (cause) =>
                  Effect.logError("Could not record plugin tool call", {
                    attemptId,
                    tool: name,
                    cause,
                  }).pipe(Effect.as(error("Could not record this tool call"))),
              }),
              Effect.tap((result) =>
                Effect.logInfo("Plugin tool call finished", {
                  attemptId,
                  tool: name,
                  isError: result.isError,
                }),
              ),
            ),
        );
        const recover = (id: string) =>
          calls.lookup(EffectKey.make(`tool:${attemptId}:${id}`)).pipe(
            Effect.map(Option.getOrElse(() => error(INTERRUPTED_TOOL_ACTION))),
            Effect.catch((cause) =>
              Effect.logError("Could not read interrupted tool action", {
                attemptId,
                tool: name,
                cause,
              }).pipe(Effect.as(error(INTERRUPTED_TOOL_ACTION))),
            ),
          );
        const definition = {
          name,
          group,
          description: `${name}: ${tool?.description ?? stopped}`,
          parameters: tool === undefined ? { type: "object" } : parameters(tool),
          call,
        };
        return tool?.acts === false ? definition : { ...definition, recover };
      });
      return { tools };
    });
  }),
);
