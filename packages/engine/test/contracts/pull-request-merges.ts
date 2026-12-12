import { assert, describe, it } from "@effect/vitest";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { OperatorLogin } from "@usine/core/operator";
import { CommitSha } from "@usine/core/repository";
import { DateTime, Effect } from "effect";

import {
  PullRequestMergeRecord,
  PullRequestMerges,
} from "../../src/pull-request-merges/pull-request-merges.ts";
import { lifecycleSubmission } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

export const pullRequestMergesContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} PullRequestMerges contract`, () => {
    it.effect("returns the merges of the requested pull requests, oldest first", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const merges = yield* PullRequestMerges;
          const later = PullRequestMergeRecord.make({
            repository: lifecycleSubmission.repository,
            itemKey: lifecycleSubmission.itemKey,
            pullRequest: PullRequestNumber.make(42),
            head: CommitSha.make("a".repeat(40)),
            commit: CommitSha.make("b".repeat(40)),
            method: "squash",
            mergedBy: OperatorLogin.make("octocat"),
            mergedAt: lifecycleSubmission.event.receivedAt,
          });
          const earlier = PullRequestMergeRecord.make({
            ...later,
            method: "rebase",
            mergedAt: DateTime.subtract(later.mergedAt, { seconds: 1 }),
          });
          const other = PullRequestMergeRecord.make({
            ...later,
            itemKey: ItemKey.make("github:acme/other:pr:7"),
          });
          yield* merges.record(later);
          yield* merges.record(earlier);
          yield* merges.record(other);
          const found = yield* merges.forItems([later.itemKey]);
          const none = yield* merges.forItems([]);
          assert.deepStrictEqual(found, [earlier, later]);
          assert.deepStrictEqual(none, []);
        }),
      ),
    );
  });
};
