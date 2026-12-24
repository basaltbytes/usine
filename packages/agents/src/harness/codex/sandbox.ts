import { Effect, Option, Schema } from "effect";
import {
  ConfigReadParams,
  ConfigReadResponse,
  type ThreadStartParams,
  type TurnStartParams,
} from "../../protocol/codex/codex.ts";
import type { SessionSpec } from "../contract.ts";
import type { CodexClient, CodexConnection } from "./app-server.ts";
import { decodeResponse } from "./codec.ts";

/** Whether Codex confines the session of `spec` itself, on a member's computer. */
export const isConfined = (spec: SessionSpec): boolean =>
  spec.admitted.context.placement === "computer";

/** Returns the sandbox of every turn of `spec`: read-only without network access, or none. */
export const turnSandbox = (
  spec: SessionSpec,
): NonNullable<TurnStartParams["sandboxPolicy"]> =>
  isConfined(spec) ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };

/**
 * Returns the sandbox settings that open the thread of `spec`. A confined thread also turns off
 * the MCP servers in the member's Codex configuration, which run outside the sandbox.
 */
export const threadSandbox = Effect.fn("CodexRuntime.threadSandbox")(function* (
  connection: CodexConnection,
  client: CodexClient,
  spec: SessionSpec,
) {
  if (!isConfined(spec))
    return { sandbox: "danger-full-access" } satisfies Pick<ThreadStartParams, "sandbox">;
  const params = yield* Schema.encodeEffect(ConfigReadParams)({ includeLayers: false }).pipe(
    Effect.orDie,
  );
  const response = yield* connection.request("launch", "config/read", params);
  const { config } = yield* decodeResponse(
    ConfigReadResponse,
    "launch",
    client,
    "config read response",
    response,
  );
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
