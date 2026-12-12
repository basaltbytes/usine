import { Effect, FiberSet, Option, type Scope } from "effect";
import {
  callHostTool,
  decodeHostToolCallId,
  decodeHostToolInput,
  type HostToolSet,
  hostToolNames,
} from "../tools.ts";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { piBuiltInToolNames } from "./sdk.ts";
/** Model APIs take tool names of at most 64 characters; Pi's own tools keep their names. */
const toolNameRule = { maxLength: 64, reserved: piBuiltInToolNames };

/**
 * Defines `tools` as Pi tools, whose calls run in the calling scope. Returns them with the
 * mapping from the name that Pi reports to the toolkit name.
 */
export const servePiTools: (tools: HostToolSet) => Effect.Effect<
  {
    readonly definitions: ReadonlyArray<ToolDefinition>;
    readonly toolName: (name: string) => string;
  },
  never,
  Scope.Scope
> = Effect.fn("PiRuntime.serveTools")(function* (tools: HostToolSet) {
  const names = yield* hostToolNames(tools, toolNameRule, "flat");
  const call = callHostTool(tools, names);
  const run = yield* FiberSet.makeRuntimePromise();
  const definitions = tools.tools.map((tool): ToolDefinition =>
    defineTool({
      name: names.alias(tool.name),
      label: tool.name,
      description: tool.description,
      // Lists the tool in the system prompt's tool section, as Pi lists its own.
      promptSnippet: tool.description,
      parameters: tool.parameters,
      execute: (toolCallId, params, signal) =>
        run(
          call(
            names.alias(tool.name),
            decodeHostToolInput(params),
            decodeHostToolCallId(toolCallId),
          ),
          {
            signal,
          },
        ).then((result) => ({
          content: [{ type: "text", text: result.text }],
          details: undefined,
          isError: result.isError,
        })),
    }),
  );
  return {
    definitions,
    toolName: (reported: string) => Option.getOrElse(names.name(reported), () => reported),
  };
});
