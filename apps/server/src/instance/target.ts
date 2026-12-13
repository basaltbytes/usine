import type { UiOrigin } from "@usine/config/factory";
import type { InstanceDirectory } from "@usine/core/instance";
import { type Brand, Config, Effect, Option, Schema } from "effect";
import { readAdminToken } from "../auth/local.ts";
import { localUrl } from "../deployment.ts";
import { instanceFiles, readRecord } from "./record.ts";

export class OperatorCommandError extends Schema.TaggedError<
  OperatorCommandError,
  Brand.Brand<"@usine/server/instance/target/OperatorCommandError">
>()("OperatorCommandError", { message: Schema.String }) {}

/** Connects to the local instance as admin, or to the requested origin with a device token. */
export const operatorTarget = Effect.fn("Cli.operatorTarget")(function* (
  directory: InstanceDirectory,
  requested: Option.Option<UiOrigin>,
) {
  const target = yield* Option.match(requested, {
    onSome: (origin) =>
      Config.Redacted("USINE_TOKEN").pipe(
        Effect.mapBoth({
          onSuccess: (token) => ({ origin: String(origin), token }),
          onFailure: () =>
            OperatorCommandError.make({
              message: `Set USINE_TOKEN to an instance token for ${origin}. Run usine sign-in ${origin} to create one.`,
            }),
        }),
      ),
    onNone: () =>
      Effect.gen(function* () {
        const record = yield* readRecord(instanceFiles(directory)).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() =>
            OperatorCommandError.make({
              message: "Run this command from a running instance folder or pass --origin <url>.",
            }),
          ),
        );
        const token = yield* readAdminToken(directory);
        return { origin: localUrl(record.launch), token };
      }),
  });
  yield* Effect.annotateCurrentSpan({ origin: target.origin });
  return target;
});
