import { Effect, FiberSet } from "effect";
import { callHostTool, type HostToolSet, hostToolNames, toolGroups } from "../tools.ts";
import type { ClaudeTool, ClaudeToolServer } from "./sdk.ts";
/** The MCP server that serves a session's usine tools. */
const TOOL_SERVER = "usine";
/** The prefix that Claude Code gives the tools of `TOOL_SERVER`. */
const TOOL_PREFIX = `mcp__${TOOL_SERVER}__`;
/** The API takes tool names of at most 64 characters, and Claude Code adds the server prefix. */
const toolNameRule = { maxLength: 64 - TOOL_PREFIX.length, reserved: new Set<string>() };

export const serveClaudeTools = Effect.fn("ClaudeRuntime.serveTools")(function* (
  tools: HostToolSet,
) {
  const run = yield* FiberSet.makeRuntimePromise();
  const reportedNames = new Map<string, string>();
  const server = yield* Effect.forEach(toolGroups(tools), (group) =>
    Effect.gen(function* () {
      const names = yield* hostToolNames(group, toolNameRule);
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
