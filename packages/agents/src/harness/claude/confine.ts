// SDK hooks and permission callbacks require native Promises.
// @effect-diagnostics asyncFunction:off -- the SDK awaits the permission callback as a promise.
import type { CanUseTool, HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { Option, Predicate, Result, Schema } from "effect";
// Resolving links under the working directory needs the host's file system, inside the callbacks.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the SDK's promise callbacks run outside Effect.
import { realpath } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the SDK's promise callbacks run outside Effect.
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ClaudeToolServer } from "./sdk.ts";

/** The fields of a tool call that have a path, or a pattern of paths. */
const PathInput = Schema.Struct({
  file_path: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  glob: Schema.optionalKey(Schema.String),
  pattern: Schema.optionalKey(Schema.String),
});
type PathInput = typeof PathInput.Type;
const decodePaths = Schema.decodeUnknownOption(PathInput);

/** Claude Code's tools that read files, with the fields that have a path. */
const PATH_FIELDS = {
  Read: ["file_path"],
  // The `pattern` of a search is the text to find, which can start or end with a space.
  Grep: ["path", "glob"],
  Glob: ["path", "pattern"],
} as const;
type Reader = keyof typeof PATH_FIELDS;
const isReader = (name: string): name is Reader => Object.hasOwn(PATH_FIELDS, name);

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

/** Returns `path` as Claude Code opens it: trimmed, with its characters composed. */
const asOpened = (path: string) => path.trim().normalize("NFC");

/**
 * Returns the real path of `path`, spelled so that Claude Code opens that same file, when it is
 * `cwd` or under it with its links resolved. Returns `undefined` for any other path.
 */
const pathInside = async (cwd: string, path: string): Promise<string | undefined> => {
  // Claude Code expands a leading `~` itself.
  if (path.startsWith("~")) return undefined;
  try {
    const root = await realpath(cwd);
    const target = await resolved(resolve(root, path.normalize("NFC")));
    const fromRoot = relative(root, target);
    if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot))
      return undefined;
    const opened = asOpened(target);
    return opened === target || (await resolved(opened)) === target ? opened : undefined;
  } catch {
    // A path that can't be resolved, such as one in a directory without access, isn't inside.
    return undefined;
  }
};

/** Splits a file pattern after the last `/` before its first wildcard. */
const splitPattern = (pattern: string) => {
  const [fixed = ""] = pattern.split(/[*?[{]/u, 1);
  const end = fixed.lastIndexOf("/") + 1;
  return { directory: pattern.slice(0, end), rest: pattern.slice(end), literal: fixed === pattern };
};

/** Returns whether every file that `pattern` can match under `base` is inside `cwd`. */
const patternIsInside = async (cwd: string, base: string, pattern: string) => {
  const { directory, literal } = splitPattern(pattern);
  return (
    !pattern.split(/[/\\{},\s]/u).includes("..") &&
    // A brace group can start another absolute or home path after the fixed part.
    !/[{,\s]\s*[~/]/u.test(pattern) &&
    !pattern.startsWith("~") &&
    (await pathInside(cwd, resolve(cwd, base, literal ? pattern : directory))) !== undefined
  );
};

/**
 * Returns the fields of a call that Claude Code gets in place of the model's, with the resolved
 * paths that were checked, or `undefined` for a call that can read outside `cwd`.
 */
const checkedPaths = async (
  cwd: string,
  name: Reader,
  { file_path: file, path = ".", glob, pattern }: PathInput,
): Promise<PathInput | undefined> => {
  if (name === "Read") {
    const opened = file === undefined ? undefined : await pathInside(cwd, file);
    return opened === undefined ? undefined : { file_path: opened };
  }
  const base = await pathInside(cwd, path);
  if (base === undefined) return undefined;
  if (name === "Grep")
    return glob === undefined || (await patternIsInside(cwd, path, glob))
      ? { path: base }
      : undefined;
  if (pattern === undefined || !(await patternIsInside(cwd, path, pattern))) return undefined;
  if (!isAbsolute(pattern)) return { path: base };
  // Claude Code searches an absolute pattern from its fixed directory, whatever `path` is.
  const { directory, rest } = splitPattern(pattern);
  const root = await pathInside(cwd, directory);
  return root === undefined ? undefined : { path: root, pattern: rest };
};

/**
 * Checks a call of the tool `name` with `input` in a session that only reads `cwd`. Succeeds with
 * the resolved paths to run a read or search inside `cwd` with, and with none for a tool of
 * `servers`. Fails with why the call is refused.
 */
export const checkedCall = async (
  cwd: string,
  servers: ReadonlyArray<Pick<ClaudeToolServer, "name">>,
  name: string,
  input: PreToolUseHookInput["tool_input"],
): Promise<Result.Result<PathInput, string>> => {
  if (servers.some((server) => name.startsWith(`mcp__${server.name}__`))) return Result.succeed({});
  if (!isReader(name))
    return Result.fail(`${name} isn't available: on a member's computer, usine only reads.`);
  const outside = `${name} can read only files in the working directory, ${cwd}, on this computer.`;
  const call = decodePaths(input);
  if (Option.isNone(call)) return Result.fail(outside);
  // Claude Code trims a path, so it would open another file than the one with the spaces.
  const padded = PATH_FIELDS[name].find((field) => {
    const value = call.value[field];
    return value !== undefined && value !== value.trim();
  });
  if (padded !== undefined)
    return Result.fail(`Remove the white space at the start and end of ${padded}.`);
  return Result.fromNullishOr(await checkedPaths(cwd, name, call.value), () => outside);
};

/** What Claude Code asks before each call of a confined session. */
export interface Confinement {
  readonly canUseTool: CanUseTool;
  readonly preToolUse: HookCallback;
}

/**
 * The callbacks that limit a Claude Code session to reading `cwd` and calling the tools of
 * `servers`. Claude Code asks `canUseTool` about a call that no rule allows, and runs the hook
 * before every call, so a rule in managed settings can't allow a call that `checkedCall` refuses.
 * Both have Claude Code open the paths that were checked instead of the model's.
 */
export const confinement = (
  cwd: string,
  servers: ReadonlyArray<Pick<ClaudeToolServer, "name">>,
): Confinement => ({
  canUseTool: async (name, input) =>
    Result.match(await checkedCall(cwd, servers, name, input), {
      onSuccess: (paths) => ({ behavior: "allow", updatedInput: { ...input, ...paths } }),
      onFailure: (message) => ({ behavior: "deny", message }),
    }),
  preToolUse: async (event) => {
    if (event.hook_event_name !== "PreToolUse") return {};
    const { tool_name: name, tool_input: input } = event;
    const checked = await checkedCall(cwd, servers, name, input);
    if (Result.isFailure(checked))
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: checked.failure,
        },
      };
    // A tool of `servers` has no path to replace.
    if (!isReader(name) || !Predicate.isObject(input)) return {};
    const updatedInput = { ...input, ...checked.success };
    return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } };
  },
});
