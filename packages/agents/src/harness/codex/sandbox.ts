// @effect-diagnostics asyncFunction:off -- the folder read below answers with a promise.
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect";
// The runtimes have no `FileSystem`, and a confined Codex runs on this host.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the runtimes have no FileSystem.
import { readdir } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the runtimes have no Path.
import { dirname, join } from "node:path";
import {
  ConfigReadParams,
  ConfigReadResponse,
  type ThreadStartParams,
  type TurnStartParams,
} from "../../protocol/codex/codex.ts";
import type { SessionSpec } from "../contract.ts";
import { type CodexClient, type CodexConnection, operationError } from "./app-server.ts";
import { decodeResponse } from "./codec.ts";

/** Whether Codex confines the session of `spec` itself, on a member's computer. */
export const isConfined = (spec: SessionSpec): boolean =>
  spec.admitted.context.placement === "computer";

/** Returns the sandbox of every turn of `spec`: read-only without network access, or none. */
export const turnSandbox = (spec: SessionSpec): NonNullable<TurnStartParams["sandboxPolicy"]> =>
  isConfined(spec) ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };

type ConfigLayer = (typeof ConfigReadResponse.Type.layers)[number];

/** Returns the folder whose `rules` Codex loads with `layer`, or `None` for a layer without one. */
const layerFolder = ({ name, disabledReason }: ConfigLayer): Option.Option<string> => {
  if (Predicate.isNotNullish(disabledReason)) return Option.none();
  switch (name.type) {
    case "system":
    case "user":
      return Option.map(Option.fromUndefinedOr(name.file), dirname);
    case "project":
      return Option.fromUndefinedOr(name.dotCodexFolder);
    default:
      return Option.none();
  }
};

/** Returns the rule files in `folder`, and none when there is no such folder. */
const ruleFiles = async (folder: string): Promise<ReadonlyArray<string>> => {
  try {
    const files = await readdir(folder);
    return files.filter((file) => file.endsWith(".rules"));
  } catch (error) {
    if (
      Predicate.hasProperty(error, "code") &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return [];
    throw error;
  }
};

/**
 * Refuses a session whose configuration has rule files. A rule that allows a command runs it
 * outside the sandbox, and Codex has no setting that turns rules off. usine's own Codex home has
 * none, but the rules in the computer's system folder apply in every home.
 */
const refuseRules = Effect.fn("CodexRuntime.refuseRules")(function* (
  client: CodexClient,
  layers: ReadonlyArray<ConfigLayer>,
) {
  const folders = Arr.dedupe(Arr.getSomes(layers.map(layerFolder))).map((folder) =>
    join(folder, "rules"),
  );
  for (const folder of folders) {
    const rules = yield* Effect.tryPromise({
      try: () => ruleFiles(folder),
      catch: (cause) =>
        operationError("launch", client, `usine can't read the Codex rules in ${folder}`, cause),
    });
    if (rules.length === 0) continue;
    yield* Effect.logWarning("Refused a Codex session whose configuration has rules", {
      sessionId: Option.getOrUndefined(client.sessionId),
      folder,
      rules: rules.length,
    });
    return yield* operationError(
      "launch",
      client,
      `Codex has rules in ${folder}, which can run commands outside its sandbox. Remove them to run the supervisor on this computer.`,
      undefined,
    );
  }
});

/**
 * Returns the sandbox settings that open the thread of `spec`. For a confined thread, it also
 * turns off the MCP servers in Codex's configuration, which run outside the sandbox, and refuses a
 * configuration with rules.
 */
export const threadSandbox = Effect.fn("CodexRuntime.threadSandbox")(function* (
  connection: CodexConnection,
  client: CodexClient,
  spec: SessionSpec,
) {
  if (!isConfined(spec))
    return { sandbox: "danger-full-access" } satisfies Pick<ThreadStartParams, "sandbox">;
  const params = yield* Schema.encodeEffect(ConfigReadParams)({
    includeLayers: true,
    cwd: spec.cwd,
  }).pipe(Effect.orDie);
  const response = yield* connection.request("launch", "config/read", params);
  const { config, layers } = yield* decodeResponse(
    ConfigReadResponse,
    "launch",
    client,
    "config read response",
    response,
  );
  yield* refuseRules(client, layers);
  const servers = Object.keys(config.mcp_servers ?? {});
  yield* Effect.logInfo("Codex runs in its read-only sandbox without network access", {
    sessionId: Option.getOrUndefined(client.sessionId),
    disabledMcpServers: servers.length,
  });
  return {
    sandbox: "read-only",
    config: {
      mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
    },
  } satisfies Pick<ThreadStartParams, "sandbox" | "config">;
});
