import type { AgentSessionId } from "@usine/core/agent/session";
import { Effect, Option, Schema } from "effect";
import {
  callHostTool,
  decodeHostToolInput,
  hostToolNames,
  type HostToolSet,
  toolGroups,
} from "../tools.ts";
import type { AntigravityMcpReply, AntigravityMcpRequest } from "./connection.ts";
import { antigravityToolNameRule } from "./descriptor.ts";

const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";

const InitializeParams = Schema.Struct({
  protocolVersion: Schema.optionalKey(Schema.String),
});

const ToolCallParams = Schema.Struct({
  name: Schema.NonEmptyString,
  arguments: Schema.optionalKey(Schema.Json),
});

const CallMcpToolInput = Schema.Struct({
  ServerName: Schema.optionalKey(Schema.String),
  ToolName: Schema.optionalKey(Schema.String),
  serverName: Schema.optionalKey(Schema.String),
  toolName: Schema.optionalKey(Schema.String),
});

const decodeInitParams = Schema.decodeUnknownOption(InitializeParams);
const decodeCallMcpInput = Schema.decodeUnknownOption(CallMcpToolInput);

/** Tool groups and MCP handler prepared for an Antigravity ACP session. */
export interface ServedAntigravityTools {
  readonly mcpGroups: ReadonlyArray<string>;
  readonly serveMcp:
    | ((request: AntigravityMcpRequest) => Effect.Effect<AntigravityMcpReply>)
    | undefined;
  /** Maps an ACP tool name and input back to the canonical usine tool name when it is ours. */
  readonly resolveToolName: (rawName: string, rawInput?: Schema.Json) => string;
}

/**
 * Prepares `hostTools` for serving over Antigravity's loopback HTTP MCP bridge.
 * Returns the MCP group names to expose, the JSON-RPC handler for each incoming MCP request
 * (`initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `prompts/list`), and a
 * resolver mapping ACP tool names (including `call_mcp_tool` invocations) back to canonical usine
 * tool names.
 */
export const serveAntigravityTools = Effect.fn("Antigravity.serveTools")(function* (
  hostTools: HostToolSet,
  sessionId: AgentSessionId,
): Effect.fn.Return<ServedAntigravityTools> {
  if (hostTools.tools.length === 0) {
    return {
      mcpGroups: [],
      serveMcp: undefined,
      resolveToolName: (rawName) => rawName,
    };
  }

  const groups = toolGroups(hostTools);
  const byGroup = new Map<
    string,
    {
      readonly descriptors: ReadonlyArray<{
        readonly name: string;
        readonly description: string;
        readonly inputSchema: Schema.Json;
        readonly _meta: { readonly "antigravity/alwaysLoad": true };
      }>;
      readonly aliases: ReadonlyMap<string, string>;
      readonly call: ReturnType<typeof callHostTool>;
    }
  >();
  const prefixedNames = new Map<string, string>();
  const usineAliases = new Map<string, string>();
  let nextCall = 0;

  for (const { group, tools: members } of groups) {
    const groupSet: HostToolSet = { tools: members };
    const named = yield* hostToolNames(groupSet, antigravityToolNameRule(group), "grouped");
    const aliases = new Map<string, string>();
    const descriptors = members.map((tool) => {
      const alias = named.alias(tool.name);
      aliases.set(alias, tool.name);
      if (group === "usine") usineAliases.set(alias, tool.name);
      prefixedNames.set(`mcp_${group}_${alias}`, tool.name);
      prefixedNames.set(`mcp__${group}__${alias}`, tool.name);
      return {
        name: alias,
        description: tool.description,
        // SAFETY: `JsonSchema.JsonSchema` is a plain JSON object representing the tool's schema.
        inputSchema: tool.parameters as Schema.Json,
        _meta: { "antigravity/alwaysLoad": true as const },
      };
    });
    byGroup.set(group, {
      descriptors,
      aliases,
      call: callHostTool(groupSet, named),
    });
  }

  const resolveToolName = (rawName: string, rawInput?: Schema.Json): string => {
    if (rawName === "call_mcp_tool" && rawInput !== undefined) {
      const decoded = decodeCallMcpInput(rawInput);
      if (Option.isSome(decoded)) {
        const group = decoded.value.ServerName ?? decoded.value.serverName;
        const tool = decoded.value.ToolName ?? decoded.value.toolName;
        if (group !== undefined && tool !== undefined) {
          const found = byGroup.get(group)?.aliases.get(tool);
          if (found !== undefined) return found;
        }
      }
    }
    return prefixedNames.get(rawName) ?? usineAliases.get(rawName) ?? rawName;
  };

  const serveMcp = Effect.fn("Antigravity.handleMcpRequest")(function* (
    request: AntigravityMcpRequest,
  ): Effect.fn.Return<AntigravityMcpReply> {
    yield* Effect.annotateCurrentSpan({
      sessionId,
      group: request.group,
      method: request.method,
    });
    if (request.method === "initialize") {
      const clientVersion = Option.match(decodeInitParams(request.params), {
        onNone: () => DEFAULT_MCP_PROTOCOL_VERSION,
        onSome: (decoded) => decoded.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION,
      });
      return {
        ok: true,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: { name: `usine-${request.group}`, version: "1.0.0" },
        },
      };
    }
    if (request.method === "ping") {
      return { ok: true, result: {} };
    }
    if (request.method === "resources/list") {
      return { ok: true, result: { resources: [] } };
    }
    if (request.method === "prompts/list") {
      return { ok: true, result: { prompts: [] } };
    }
    const server = byGroup.get(request.group);
    if (server === undefined) {
      yield* Effect.logWarning("Refused MCP request for unknown usine tool group", {
        sessionId,
        group: request.group,
        method: request.method,
      });
      return {
        ok: false,
        code: -32602,
        message: `Unknown usine MCP tool group "${request.group}"`,
      };
    }
    if (request.method === "tools/list") {
      return { ok: true, result: { tools: server.descriptors } };
    }
    if (request.method === "tools/call") {
      const decoded = Schema.decodeUnknownOption(ToolCallParams)(request.params);
      if (Option.isNone(decoded)) {
        yield* Effect.logWarning("Refused MCP tools/call with invalid parameters", {
          sessionId,
          group: request.group,
        });
        return { ok: false, code: -32602, message: "Invalid tools/call parameters" };
      }
      nextCall += 1;
      const callId = Option.some(`mcp-${request.group}-${nextCall}`);
      const input =
        decoded.value.arguments === undefined
          ? Option.some<Schema.Json>({})
          : decodeHostToolInput(decoded.value.arguments);
      const outcome = yield* server.call(decoded.value.name, input, callId);
      return {
        ok: true,
        result: {
          isError: outcome.isError,
          content: [{ type: "text", text: outcome.text }],
        },
      };
    }
    yield* Effect.logWarning("Refused unsupported MCP method", {
      sessionId,
      group: request.group,
      method: request.method,
    });
    return { ok: false, code: -32601, message: `Method not found: ${request.method}` };
  });

  return {
    mcpGroups: Array.from(byGroup.keys()),
    serveMcp,
    resolveToolName,
  };
});
