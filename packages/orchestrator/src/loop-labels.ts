import { labelChangeAt } from "@usine/config/loop";
import type { ItemNumber } from "@usine/core/item";
import type { LoopLabelChange, LoopLabelMoment, LoopName } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import { LoopLabelWriter, LoopLabelWriteError } from "@usine/engine/loop-labels";
import { GitHubItemWriter, ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Layer, Option } from "effect";
import { CurrentInstance } from "./current-instance/current-instance.ts";

/**
 * Reads the label changes from the current definition of each Loop and writes them with the
 * GitHub App's installation token.
 */
export const loopLabelWriterLayer: Layer.Layer<
  LoopLabelWriter,
  never,
  CurrentInstance | GitHubItemWriter
> = Layer.effect(
  LoopLabelWriter,
  Effect.gen(function* () {
    const instances = yield* CurrentInstance;
    const writer = yield* GitHubItemWriter;
    return {
      declared: Effect.fn("LoopLabelWriter.declared")(function* (
        name: LoopName,
        moment: LoopLabelMoment,
      ) {
        yield* Effect.annotateCurrentSpan({ loop: name, moment });
        const { loops } = yield* instances.get;
        const loop = loops.find((candidate) => candidate.name === name);
        if (loop === undefined) {
          yield* Effect.logInfo(
            "The Run's Loop isn't configured anymore; usine applies no label change",
            { loop: name, moment },
          );
          return Option.none();
        }
        return labelChangeAt(loop.labels, moment);
      }),
      apply: Effect.fn("LoopLabelWriter.apply")(
        function* (repository: RepositoryName, item: ItemNumber, change: LoopLabelChange) {
          yield* Effect.annotateCurrentSpan({ repository, item });
          yield* writer.updateLabels(
            repository,
            item,
            ItemLabelMutation.make({ add: change.add, remove: change.remove }),
          );
        },
        Effect.mapError((error) => LoopLabelWriteError.make({ message: error.message })),
      ),
    };
  }),
);
