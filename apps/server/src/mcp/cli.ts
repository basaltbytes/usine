import { operatorTarget } from "../instance/target.ts";
import { NodeStdio } from "@effect/platform-node";
import type { InstanceDirectory } from "@usine/core/instance";
import { Effect, Layer } from "effect";
import type { McpCommand } from "../cli.ts";
import { McpStartError, stdioServer } from "./stdio.ts";

/**
 * Runs `usine mcp`. With `--origin`, it serves the tools of that instance with `USINE_TOKEN`;
 * otherwise it serves the running instance of `directory` with the local admin token.
 */
export const mcpCommand = Effect.fn("Cli.mcp")(function* (
  directory: InstanceDirectory,
  command: McpCommand,
) {
  const target = yield* operatorTarget(directory, command.origin).pipe(
    Effect.catchTag("OperatorCommandError", ({ message }) =>
      Effect.fail(McpStartError.make({ message })),
    ),
  );
  yield* Effect.annotateCurrentSpan({ origin: target.origin });
  return yield* Layer.launch(
    stdioServer(target.origin, target.token).pipe(Layer.provide(NodeStdio.layer)),
  );
});
