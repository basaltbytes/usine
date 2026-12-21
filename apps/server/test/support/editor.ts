// @stub-spawner
import { ConfigProvider, Effect, Layer, type PlatformError, Redacted } from "effect";
import { ChildProcessSpawner } from "effect/process";

export type Editor = (file: string) => Effect.Effect<number, PlatformError.PlatformError>;

export const editorLayer = (edit?: Editor) =>
  Layer.merge(
    ConfigProvider.layer(ConfigProvider.fromUnknown({ EDITOR: "test-editor" })),
    Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
      exitCode: (command) =>
        Effect.gen(function* () {
          const file = command._tag === "StandardCommand" ? command.args.at(-1) : undefined;
          if (edit === undefined || file === undefined || Redacted.isRedacted(file))
            return yield* Effect.die("Unexpected editor command");
          const status = yield* edit(file);
          return ChildProcessSpawner.ExitCode(status);
        }),
    }),
  );
