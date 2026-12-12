import { labelChangeAt } from "@usine/config/loop";
import { GitHubItemKey } from "@usine/github/item";
import type { ItemKey } from "@usine/core/item";
import {
  LoopGreenLabels,
  type LoopLabelChange,
  type LoopLabelMoment,
  type LoopName,
  type LoopStageMoment,
} from "@usine/core/loop";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { LoopLabelWriter, LoopLabelWriteError } from "@usine/engine/loop-labels";
import { GitHubItemWriter, ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Layer, Option, Schema } from "effect";
import { CurrentInstance } from "./current-instance/current-instance.ts";

/**
 * Reads the label changes, the changes for a passed CI, and the outcomes from the current
 * definition of each Loop and writes them with the GitHub App's installation token.
 */
export const loopLabelWriterLayer: Layer.Layer<
  LoopLabelWriter,
  never,
  CurrentInstance | GitHubItemWriter
> = Layer.effect(
  LoopLabelWriter,
  Effect.gen(function* () {
    const decodeItem = Schema.decodeOption(GitHubItemKey);
    const instances = yield* CurrentInstance;
    const writer = yield* GitHubItemWriter;
    /** Returns the current definition of the Loop `name`, or logs that it isn't configured. */
    const configured = Effect.fnUntraced(function* (
      name: LoopName,
      moment: LoopLabelMoment | "green",
    ) {
      const { loops } = yield* instances.get;
      const loop = loops.find((candidate) => candidate.name === name);
      if (loop === undefined)
        yield* Effect.logInfo(
          "The Run's Loop isn't configured anymore; usine applies no label change",
          { loop: name, moment },
        );
      return Option.fromUndefinedOr(loop);
    });
    return {
      declared: Effect.fn("LoopLabelWriter.declared")(function* (
        name: LoopName,
        moment: LoopStageMoment,
      ) {
        yield* Effect.annotateCurrentSpan({ loop: name, moment });
        const loop = yield* configured(name, moment);
        return Option.flatMap(loop, ({ labels }) => labelChangeAt(labels, moment));
      }),
      outcomes: Effect.fn("LoopLabelWriter.outcomes")(function* (name: LoopName) {
        yield* Effect.annotateCurrentSpan({ loop: name });
        const loop = yield* configured(name, "outcome");
        return Option.flatMap(loop, ({ labels }) =>
          Option.flatMap(labels, ({ outcomes }) => outcomes),
        );
      }),
      onGreen: Effect.fn("LoopLabelWriter.onGreen")(function* (name: LoopName) {
        yield* Effect.annotateCurrentSpan({ loop: name });
        const loop = yield* configured(name, "green");
        return Option.map(loop, ({ labels }) =>
          Option.getOrElse(
            Option.flatMap(labels, ({ onGreen }) => onGreen),
            () => LoopGreenLabels.make({}),
          ),
        );
      }),
      numberIn: (key: ItemKey, repository: RepositoryName) =>
        Option.flatMap(decodeItem(key), ([, owner, number]) =>
          canonicalRepositoryName(owner) === canonicalRepositoryName(repository)
            ? Option.some(number)
            : Option.none(),
        ),
      apply: Effect.fn("LoopLabelWriter.apply")(function* (key: ItemKey, change: LoopLabelChange) {
        const decoded = decodeItem(key);
        if (Option.isNone(decoded)) return Option.none<RepositoryName>();
        const [, repository, item] = decoded.value;
        yield* Effect.annotateCurrentSpan({ repository, item });
        yield* writer
          .updateLabels(
            repository,
            item,
            ItemLabelMutation.make({ add: change.add, remove: change.remove }),
          )
          .pipe(
            Effect.mapError((error) =>
              LoopLabelWriteError.make({ repository, message: error.message }),
            ),
          );
        return Option.some(repository);
      }),
    };
  }),
);
