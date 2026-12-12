import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { type LoopLabelChange } from "@usine/core/loop";
import { Effect, Option, Schema } from "effect";
import type { LoopLabelWriteError } from "../src/loop-labels/model.ts";

export const labelRepository = RepositoryName.make("basaltbytes/usine");
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, RepositoryName, PullRequestNumber])),
);
export const numberIn = (key: ItemKey, repository: RepositoryName) =>
  Option.flatMap(decode(key), ([, repo, number]) =>
    repo === repository ? Option.some(number) : Option.none(),
  );

export const labelApply =
  (
    write: (
      repository: RepositoryName,
      number: PullRequestNumber,
      change: LoopLabelChange,
    ) => Effect.Effect<void, LoopLabelWriteError>,
  ) =>
  (key: ItemKey, change: LoopLabelChange) =>
    Option.match(decode(key), {
      onNone: () => Effect.succeedNone,
      onSome: ([, repository, number]) =>
        write(repository, number, change).pipe(Effect.as(Option.some(repository))),
    });
