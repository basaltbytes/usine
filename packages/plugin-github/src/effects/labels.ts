import { GITHUB_LABELS, LABEL_INSTRUCTIONS } from "@usine/core/effect";
import { PullRequestNumber, rawItemRef } from "@usine/core/item";
import { canonicalLabelName } from "@usine/core/label";
import { LoopLabelChange } from "@usine/core/loop";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { GitHubItemKey, gitHubItemKey } from "@usine/github/item";
import { ItemLabelMutation } from "@usine/github/item-writer";
import { gitHubPluginName, issueStreamName, pullRequestStreamName } from "@usine/github/items";
import { PluginGitHub } from "@usine/github/plugin";
import {
  BoundEffect,
  EFFECT_MOMENTS,
  EffectHandlers,
  type EffectPlan,
  type EffectHandler,
  type EffectContext,
  type EffectSpec,
  EffectRefusedError,
} from "@usine/plugin/effect";
import { Effect, Layer, Option, Result, Schema } from "effect";

const Arguments = Schema.Struct({
  ...LoopLabelChange.fields,
  target: Schema.Literals(["item", "pull_request"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("item" as const)),
  ),
});
const Labels = Schema.Struct({
  repository: Schema.optionalKey(RepositoryName),
  item: PullRequestNumber,
  ...LoopLabelChange.fields,
});
export const labelSpec: EffectSpec<typeof Arguments.Type> = {
  name: GITHUB_LABELS,
  args: Arguments,
  moments: EFFECT_MOMENTS,
  streams: [issueStreamName, pullRequestStreamName],
  templated: false,
  idempotent: true,
  revertible: true,
  instructions: Option.some(LABEL_INSTRUCTIONS),
};
const skip = (reason: string) => Result.fail({ reason });
const decodeItem = Schema.decodeOption(GitHubItemKey);
export const labelPlan: EffectPlan<typeof Arguments.Type> = {
  check({ add, remove, target }, { stream, moments }) {
    if (
      target === "pull_request" &&
      (stream !== issueStreamName || moments.some((moment) => moment !== "ci_green"))
    )
      return [
        { path: ["target"], message: "Only ci_green on github.issue can target the pull request" },
      ];
    const added = new Set(add.map(canonicalLabelName));
    return remove.some((label) => added.has(canonicalLabelName(label)))
      ? [{ path: ["remove"], message: "A label cannot be both added and removed" }]
      : [];
  },
  bind({ add, remove, target }, context) {
    if (add.length === 0 && remove.length === 0) return skip("No labels to add or remove");
    const ref =
      target === "item"
        ? context.item
        : Option.map(context.pullRequest, (number) =>
            rawItemRef(
              gitHubItemKey(context.workRepository, number),
              gitHubPluginName,
              pullRequestStreamName,
            ),
          );
    if (Option.isNone(ref)) return skip("No target item");
    const decoded = decodeItem(ref.value.key);
    if (Option.isNone(decoded)) return skip("The target is not a GitHub item");
    const [, repository, item] = decoded.value;
    if (
      context.moment === "ci_green" &&
      canonicalRepositoryName(context.workRepository) !== canonicalRepositoryName(repository)
    )
      return skip("The item is outside the work repository");
    return Result.succeed(
      BoundEffect.make({
        effect: GITHUB_LABELS,
        target: ref,
        args: { repository, item, add, remove },
      }),
    );
  },
};

export const gitHubLabelHandler = (items: PluginGitHub["Service"]["items"]): EffectHandler => {
  const write = (inverse: boolean) =>
    Effect.fn("GitHubLabels.write")(function* (bound: BoundEffect, context: EffectContext) {
      const {
        repository = context.workRepository,
        item,
        add,
        remove,
      } = yield* Schema.decodeUnknownEffect(Labels)(bound.args).pipe(
        Effect.mapError((error) => EffectRefusedError.make({ message: error.message })),
      );
      yield* Effect.annotateCurrentSpan({ repository, item, inverse });
      yield* items
        .updateLabels(
          repository,
          item,
          ItemLabelMutation.make(inverse ? { add: remove, remove: add } : { add, remove }),
        )
        .pipe(Effect.mapError((error) => EffectRefusedError.make({ message: error.message })));
    });
  return { ...labelPlan, apply: write(false), revert: Option.some(write(true)) };
};
export const labelHandlers = Layer.effect(
  EffectHandlers,
  Effect.map(PluginGitHub, ({ items }) => new Map([[GITHUB_LABELS, gitHubLabelHandler(items)]])),
);
