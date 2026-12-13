import { storedUpgradeChannel } from "@usine/config/sqlite";
import type { InstanceDirectory } from "@usine/core/instance";
import type { UpgradeChannel } from "@usine/core/upgrade";
import { runtimeStoreReaderLayer } from "@usine/engine/local-sqlite";
import { Effect, Layer, Predicate } from "effect";

export const instanceUpgradeChannel = Effect.fn("Cli.instanceUpgradeChannel")(function* (
  directory: InstanceDirectory,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  return yield* runtimeStoreReaderLayer(directory).pipe(
    Layer.build,
    Effect.flatMap((context) => storedUpgradeChannel.pipe(Effect.provideContext(context))),
    Effect.scoped,
    Effect.tapError(({ _tag, operation, cause }) =>
      Effect.logWarning("Could not read the instance's upgrade channel. Using latest.", {
        instanceDirectory: directory,
        operation,
        errorTag: _tag,
        reason: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
      }),
    ),
    Effect.orElseSucceed((): UpgradeChannel => "latest"),
  );
});
