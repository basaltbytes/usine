// SDK hooks and permission callbacks require native Promises.
// @effect-diagnostics asyncFunction:off -- the SDK awaits the permission callback as a promise.
import type { CanUseTool, HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { Option, Predicate, Schema } from "effect";
// Resolving links under the working directory needs the host's file system, inside the callbacks.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the SDK's promise callbacks run outside Effect.
import { realpath } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the SDK's promise callbacks run outside Effect.
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ClaudeToolServer } from "./sdk.ts";

const ReadInput = Schema.Struct({ file_path: Schema.String });
const SearchInput = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  glob: Schema.optionalKey(Schema.String),
});
const GlobInput = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  pattern: Schema.String,
});
const decodeRead = Schema.decodeUnknownOption(ReadInput);
const decodeSearch = Schema.decodeUnknownOption(SearchInput);
const decodeGlob = Schema.decodeUnknownOption(GlobInput);

/** Returns the real path of `path`, or of its nearest directory that exists with the rest added. */
const resolved = async (path: string): Promise<string> => {
  try {
    return await realpath(path);
  } catch (error) {
    const missing =
      Predicate.hasProperty(error, "code") && (error.code === "ENOENT" || error.code === "ENOTDIR");
    const parent = dirname(path);
    if (!missing || parent === path) throw error;
    return join(await resolved(parent), relative(parent, path));
  }
};

/** Returns whether `path`, with its links resolved, is `cwd` or under it. */
const isInside = async (cwd: string, path: string): Promise<boolean> => {
  // Claude Code expands a leading `~` itself.
  if (path.startsWith("~")) return false;
  try {
    const root = await realpath(cwd);
    const target = relative(root, await resolved(resolve(root, path)));
    return target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target);
  } catch {
    // A path that can't be resolved, such as one in a directory without access, isn't inside.
    return false;
  }
};

/** Returns the directory part of a file pattern before its first wildcard. */
const fixedPart = (pattern: string) => {
  const [fixed = ""] = pattern.split(/[*?[{]/u, 1);
  if (fixed === pattern) return pattern;
  const directory = fixed.slice(0, fixed.lastIndexOf("/") + 1);
  return directory === "" ? "." : directory;
};

/** Returns whether every file that `pattern` can match under `base` is inside `cwd`. */
const patternIsInside = async (cwd: string, base: string, pattern: string) =>
  !pattern.split(/[/\\{},]/u).includes("..") &&
  // A brace group can start another absolute or home path after the fixed part.
  !/[{,]\s*[~/]/u.test(pattern) &&
  !pattern.startsWith("~") &&
  (await isInside(cwd, resolve(cwd, base, fixedPart(pattern))));

/**
 * Returns why a call of the tool `name` with `input` is refused in a session that only reads
 * `cwd`, or `None` for a call of a tool of `servers` or a read or search inside `cwd`.
 */
export const refusedCall = async (
  cwd: string,
  servers: ReadonlyArray<Pick<ClaudeToolServer, "name">>,
  name: string,
  input: PreToolUseHookInput["tool_input"],
): Promise<Option.Option<string>> => {
  if (servers.some((server) => name.startsWith(`mcp__${server.name}__`))) return Option.none();
  const outside = Option.some(
    `${name} can read only files in the working directory, ${cwd}, on this computer.`,
  );
  const inside = async () => {
    switch (name) {
      case "Read": {
        const read = decodeRead(input);
        return Option.isSome(read) && (await isInside(cwd, read.value.file_path));
      }
      case "Grep": {
        const search = decodeSearch(input);
        if (Option.isNone(search)) return false;
        const { path = ".", glob } = search.value;
        return (
          (await isInside(cwd, path)) &&
          (glob === undefined || (await patternIsInside(cwd, path, glob)))
        );
      }
      case "Glob": {
        const search = decodeGlob(input);
        if (Option.isNone(search)) return false;
        const { path = ".", pattern } = search.value;
        return (await isInside(cwd, path)) && (await patternIsInside(cwd, path, pattern));
      }
      default:
        return undefined;
    }
  };
  const allowed = await inside();
  if (allowed === undefined)
    return Option.some(`${name} isn't available: on a member's computer, usine only reads.`);
  return allowed ? Option.none() : outside;
};

/** What Claude Code asks before each call of a confined session. */
export interface Confinement {
  readonly canUseTool: CanUseTool;
  readonly preToolUse: HookCallback;
}

/**
 * The callbacks that limit a Claude Code session to reading `cwd` and calling the tools of
 * `servers`. Claude Code asks `canUseTool` about a call that no rule allows, and runs the hook
 * before every call, so a rule in managed settings can't allow a call that `refusedCall` refuses.
 */
export const confinement = (
  cwd: string,
  servers: ReadonlyArray<Pick<ClaudeToolServer, "name">>,
): Confinement => ({
  canUseTool: async (name, input) =>
    Option.match(await refusedCall(cwd, servers, name, input), {
      onNone: () => ({ behavior: "allow", updatedInput: input }),
      onSome: (message) => ({ behavior: "deny", message }),
    }),
  preToolUse: async (event) =>
    event.hook_event_name !== "PreToolUse"
      ? {}
      : Option.match(await refusedCall(cwd, servers, event.tool_name, event.tool_input), {
          onNone: () => ({}),
          onSome: (reason) => ({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          }),
        }),
});
