import { GitHubItemKey } from "@usine/github/item";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import type { LoopEvaluationFailure } from "@usine/plugin/source";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Option, Schema } from "effect";
import { coreFailure, loopEvaluationFailed } from "../core-messages.ts";

/** Returns the key of the source failure of `loop` on `item`. */
export const evaluationFailureKey = (loop: LoopName, item: ItemKey): string =>
  `evaluation:${loop}:${item}`;

const decodeGitHubItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/** Names an item in a sentence: `#28` for an issue or pull request, else its repository. */
const itemReference = (item: ItemKey, repository: RepositoryName): string =>
  Option.match(decodeGitHubItemKey(item), {
    onSome: ([, , number]) => `#${number}`,
    onNone: () => `in ${repository}`,
  });

const failedPart = (failure: LoopEvaluationFailure): string =>
  failure.stage === "repository"
    ? "repository"
    : failure.stage === "labels"
      ? "reading the item's labels"
      : failure.stage === "if"
        ? "if:"
        : Option.match(failure.expression, {
            onNone: () => "prompt",
            onSome: (expression) => `prompt {{ ${expression} }}`,
          });

/** Returns the source failure of a loop that couldn't evaluate an item of `stream`. */
export const evaluationSourceFailure = (
  stream: StreamDescriptor,
  repository: Option.Option<RepositoryName>,
  item: ItemKey,
  failure: LoopEvaluationFailure,
) =>
  coreFailure(
    loopEvaluationFailed,
    {
      loop: failure.loop,
      repository: Option.getOrElse(repository, () => ""),
      item,
      stream: stream.name,
      streamLabel: stream.label,
      stage: failure.stage,
      part: failedPart(failure),
      reference: Option.match(repository, {
        onNone: () => item,
        onSome: (repo) => itemReference(item, repo),
      }),
      expression: Option.getOrNull(failure.expression),
      errorTag: failure.errorTag,
      error: failure.message,
    },
    {
      key: evaluationFailureKey(failure.loop, item),
      repository: Option.getOrUndefined(repository),
      loop: failure.loop,
    },
  );
