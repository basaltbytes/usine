import { Effect, FiberSet } from "effect";
import { callHostTool, type HostToolSet, hostToolNames, toolGroups } from "../tools.ts";
import type { ClaudeTool, ClaudeToolServer } from "./sdk.ts";
import { claudeToolNameRule } from "./descriptor.ts";

export const serveClaudeTools = Effect.fn("ClaudeRuntime.serveTools")(function* (
  tools: HostToolSet,
) {
  const run = yield* FiberSet.makeRuntimePromise();
  const reportedNames = new Map<string, string>();
  const server = yield* Effect.forEach(toolGroups(tools), (group) =>
    Effect.gen(function* () {
      const names = yield* hostToolNames(group, claudeToolNameRule(group.group));
      const call = callHostTool(group, names, "replayable");
      return {
        name: group.group,
        tools: group.tools.map((tool): ClaudeTool => {
          const name = names.alias(tool.name);
          reportedNames.set(`mcp__${group.group}__${name}`, tool.name);
          return { name, description: tool.description, inputSchema: tool.parameters };
        }),
        call: (name, input, callId, signal) => run(call(name, input, callId), { signal }),
      } satisfies ClaudeToolServer;
    }),
  );
  return { server, toolName: (reported: string) => reportedNames.get(reported) ?? reported };
});
