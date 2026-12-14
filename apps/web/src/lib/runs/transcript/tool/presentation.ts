import { Match, Option, Schema } from "effect";
import type { ToolCall } from "~/lib/runs/transcript/model";
import { operationSubject } from "./operation";
import { presentFile } from "~/lib/runs/transcript/tool/files";
import {
  JsonObject,
  code,
  content,
  fields,
  object,
  string,
  type ToolSection,
} from "~/lib/runs/transcript/tool/sections";

export type { ToolSection } from "~/lib/runs/transcript/tool/sections";

/** The tool call data used by burst summaries. */
export type ToolActivity =
  | {
      readonly _tag: "Files";
      readonly operation: "read" | "edit" | "write" | "change";
      readonly paths: ReadonlyArray<string>;
    }
  | { readonly _tag: "Command"; readonly command: string | undefined }
  | { readonly _tag: "Operation"; readonly title: string; readonly subject: string }
  | { readonly _tag: "Search" | "Delegation" | "Tool" };

/** The display form of a tool call; the original payload is on `ToolCall`. */
export interface ToolPresentation {
  readonly category: "command" | "read" | "edit" | "write" | "search" | "agent" | "tool";
  readonly activity: ToolActivity;
  readonly title: string;
  readonly accessibleTitle?: string;
  /** Text above the trigger in place of its inline subject. */
  readonly lead?: string;
  /** The tool's full name, with its MCP server. */
  readonly name: string;
  readonly subject: string;
  readonly input: ReadonlyArray<ToolSection>;
  readonly output: ReadonlyArray<ToolSection>;
}

const isWrapped = (value: typeof JsonObject.Type) =>
  value.type === "mcpToolCall" || value.type === "dynamicToolCall";

const toolCategory = (
  name: string,
  input: Schema.Json | undefined,
): ToolPresentation["category"] => {
  switch (name.toLowerCase()) {
    case "bash":
    case "powershell":
    case "shell":
    case "command":
      return "command";
    case "read":
      return "read";
    case "edit":
    case "file_change":
      return "edit";
    case "write":
      return "write";
    case "grep":
    case "glob":
    case "find":
    case "ls":
    case "web_search":
      return "search";
    case "task": {
      // A supervisor task lookup shares its name with the harness's Task delegation tool.
      const args = object(input);
      return args.item !== undefined || isWrapped(args) ? "tool" : "agent";
    }
    case "subagent":
    case "agent":
      return "agent";
    default:
      return "tool";
  }
};

interface Payload {
  readonly name: string;
  readonly input: Schema.Json | undefined;
  readonly output: Schema.Json | undefined;
}
type Body = Omit<ToolPresentation, "category" | "name"> & { readonly name?: string };

const command = ({ input, output }: Payload): Body => {
  const request = object(input ?? output);
  const result = object(output);
  const command = string(request.command) ?? string(result.command);
  return {
    activity: { _tag: "Command", command },
    title: "Command",
    subject: command ?? "Command details unavailable",
    input: [
      ...(command === undefined ? [] : [code("Command", command, "bash")]),
      ...fields("Options", request, [
        "command",
        "type",
        "id",
        "status",
        "aggregatedOutput",
        "exitCode",
        "durationMs",
        "processId",
        "source",
        "commandActions",
      ]),
    ],
    output:
      result.type === "commandExecution"
        ? [
            ...content(result.aggregatedOutput, "Output"),
            ...fields("Execution", result, [
              "type",
              "id",
              "status",
              "command",
              "cwd",
              "aggregatedOutput",
              "processId",
              "source",
              "commandActions",
            ]),
          ]
        : content(output, "Output"),
  };
};

const search = ({ input, output, name }: Payload): Body => {
  const request = object(input ?? output);
  const result = object(output);
  const action = object(request.action);
  return {
    activity: { _tag: "Search" },
    title: name.toLowerCase() === "ls" ? "List files" : "Search",
    subject:
      string(request.pattern) ??
      string(request.query) ??
      string(action.query) ??
      string(action.url) ??
      string(request.path) ??
      "Search details unavailable",
    input: fields("Search", request, ["type", "id"]),
    output:
      result.type === "webSearch"
        ? fields("Search", result, ["type", "id"])
        : content(output, "Results"),
  };
};

const agent = ({ input, output }: Payload): Body => {
  const request = object(input);
  const task = string(request.task) ?? string(request.prompt);
  const subject = string(request.description) ?? task ?? "Delegated task";
  return {
    activity: { _tag: "Delegation" },
    title: "Delegated a task",
    accessibleTitle: "Delegated task",
    lead: task ?? subject,
    subject,
    input: [
      ...(task === undefined ? [] : [{ _tag: "Text" as const, label: "Task", text: task }]),
      ...fields("Agent", request, ["task", "prompt"]),
    ],
    output: content(output, "Report").map((section) =>
      section._tag === "Code"
        ? { _tag: "Text", label: section.label, text: section.text }
        : section,
    ),
  };
};

const MCP_NAME = /^mcp__(.+?)__(.+)$/u;

const tool = ({ input, output, name }: Payload): Body => {
  const request = object(input);
  const result = object(output);
  const wrapped = isWrapped(request) || isWrapped(result);
  const args = wrapped ? (request.arguments ?? result.arguments) : input;
  const mcp = MCP_NAME.exec(name);
  const operation = wrapped ? (string(request.tool) ?? string(result.tool)) : mcp?.[2];
  const server = wrapped
    ? (string(request.server) ??
      string(result.server) ??
      string(request.namespace) ??
      string(result.namespace))
    : mcp?.[1];
  const title = operation !== undefined && operation !== "" ? operation : name;
  const subject = operationSubject(server, title, args);
  return {
    activity: subject === undefined ? { _tag: "Tool" } : { _tag: "Operation", title, subject },
    title,
    name:
      !wrapped || operation === undefined
        ? name
        : server === undefined
          ? operation
          : `${server} · ${operation}`,
    subject:
      subject ??
      (Schema.is(JsonObject)(args)
        ? Object.keys(args).length === 1
          ? "1 parameter"
          : `${Object.keys(args).length} parameters`
        : Schema.is(Schema.String)(args)
          ? args
          : "Tool details"),
    input: content(args, "Parameters"),
    output: wrapped
      ? [
          ...content(result.result ?? result.contentItems, "Output"),
          ...content(result.error, "Error"),
        ]
      : content(output, "Output"),
  };
};

export const presentTool = (entry: ToolCall): ToolPresentation => {
  const payload: Payload = {
    name: entry.name,
    input: Option.match(entry.start, { onNone: () => undefined, onSome: ({ input }) => input }),
    output: Match.valueTags(entry.state, {
      Running: () => undefined,
      Stopped: () => undefined,
      Finished: ({ output }) => output,
      Error: ({ output }) => output,
    }),
  };
  const kind = toolCategory(entry.name, payload.input ?? payload.output);
  const presenters = {
    command,
    read: ({ input, output }: Payload) => presentFile(input, output, "read"),
    edit: ({ input, output }: Payload) => presentFile(input, output, "edit"),
    write: ({ input, output }: Payload) => presentFile(input, output, "write"),
    search,
    agent,
    tool,
  } satisfies Record<ToolPresentation["category"], (payload: Payload) => Body>;
  return { category: kind, name: entry.name, ...presenters[kind](payload) };
};
