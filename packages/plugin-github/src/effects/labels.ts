import { GITHUB_LABELS, LABEL_INSTRUCTIONS, OPENED_ISSUE_TARGET } from "@usine/core/effect";
import { PullRequestNumber, rawItemRef } from "@usine/core/item";
import { canonicalLabelName, GitHubLabelName, uniqueLabelNames } from "@usine/core/label";
import { LoopLabelChange } from "@usine/core/loop";
import type { StreamName } from "@usine/core/plugin";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { GitHubItemKey, gitHubItemKey } from "@usine/github/item";
import { ItemLabelMutation } from "@usine/github/item-writer";
import {
  gitHubPluginName,
  isGitHubStream,
  issueStreamName,
  pullRequestStreamName,
} from "@usine/github/items";
import { PluginGitHub } from "@usine/github/plugin";
import {
  BoundEffect,
  type EffectArgIssue,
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
  add: LoopLabelChange.fields.add,
  // Without a default, so that `check` can refuse a declared `remove` even when it's empty.
  remove: Schema.optionalKey(
    Schema.Array(GitHubLabelName).check(uniqueLabelNames((label) => label)),
  ),
  target: Schema.Literals(["item", "pull_request", OPENED_ISSUE_TARGET]).pipe(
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
  streams: "any",
  templated: false,
  idempotent: true,
  revertible: true,
  instructions: Option.some(LABEL_INSTRUCTIONS),
};
const skip = (reason: string) => Result.fail({ reason });
const decodeItem = Schema.decodeOption(GitHubItemKey);
export const labelPlan: EffectPlan<typeof Arguments.Type> = {
  check({ add, remove, target }, { stream, moments }) {
    if (target === OPENED_ISSUE_TARGET) {
      const issues: Array<EffectArgIssue> = moments
        .filter((moment) => moment !== "outcome")
        .map((moment) => ({
          path: ["target"],
          message: `The target opened_issue isn't available at ${moment}. Use it at outcome or outcome.<name>`,
        }));
      if (add.length === 0)
        issues.push({
          path: ["add"],
          message: "The target opened_issue needs at least one label to add",
        });
      if (remove !== undefined)
        issues.push({
          path: ["remove"],
          message: "The target opened_issue can't remove labels, because the issue is new",
        });
      return issues;
    }
    const unsupported = isGitHubStream(stream)
      ? []
      : [{ path: ["target"], message: `${GITHUB_LABELS} does not support ${stream}` }];
    if (
      target === "pull_request" &&
      (stream !== issueStreamName || moments.some((moment) => moment !== "ci_green"))
    )
      return [
        ...unsupported,
        { path: ["target"], message: "Only ci_green on github.issue can target the pull request" },
      ];
    const added = new Set(add.map(canonicalLabelName));
    return (remove ?? []).some((label) => added.has(canonicalLabelName(label)))
      ? [...unsupported, { path: ["remove"], message: "A label cannot be both added and removed" }]
      : unsupported;
  },
  openedIssueRefusal({ target }, { outcome }) {
    if (target !== OPENED_ISSUE_TARGET) return Option.none();
    const subject = Option.match(outcome, {
      onNone: () => "The loop",
      onSome: (name) => `Outcome ${name}`,
    });
    return Option.some(
      `${subject} labels the issue that this run opened, and the run reported none.`,
    );
  },
  bind({ add, remove = [], target }, context, openedIssue) {
    if (add.length === 0 && remove.length === 0) return skip("No labels to add or remove");
    const inWorkRepository = (number: Option.Option<number>, stream: StreamName) =>
      Option.map(number, (value) =>
        rawItemRef(gitHubItemKey(context.workRepository, value), gitHubPluginName, stream),
      );
    const ref = {
      item: () => context.item,
      pull_request: () => inWorkRepository(context.pullRequest, pullRequestStreamName),
      opened_issue: () => inWorkRepository(Option.fromUndefinedOr(openedIssue), issueStreamName),
    }[target]();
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
  return { apply: write(false), revert: Option.some(write(true)) };
};
export const labelHandlers = Layer.effect(
  EffectHandlers,
  Effect.map(PluginGitHub, ({ items }) => new Map([[GITHUB_LABELS, gitHubLabelHandler(items)]])),
);
