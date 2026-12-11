import { assert, describe, it } from "@effect/vitest";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { gitHubItemKey } from "@usine/github/items";
import { DateTime, Effect, Option, type Schema } from "effect";
import { gitHubObservation } from "../src/observation.ts";
import { issueStream, pullRequestStream } from "../src/streams.ts";

const repository = RepositoryName.make("Acme/Demo");
const updatedAt = "2026-12-01T10:00:00Z";

/** Returns the observation of item 63 of `stream` in the state of `payload`. */
const observe = (stream: "issue" | "pr", contentHash: string, payload: Schema.JsonObject) =>
  gitHubObservation(
    repository,
    {
      stream: stream === "pr" ? pullRequestStream.name : issueStream.name,
      item: gitHubItemKey(repository, 63),
      number: 63,
      contentHash,
      payload,
    },
    CycleGeneration.make(4),
  );

describe("gitHubObservation", () => {
  it.effect("pins an issue to HEAD and fingerprints it by repository, number and content", () =>
    Effect.gen(function* () {
      const observation = yield* observe("issue", "a".repeat(64), { number: 63, updatedAt });
      assert.strictEqual(observation.stream, issueStream.name);
      assert.strictEqual(observation.item, gitHubItemKey(repository, 63));
      assert.strictEqual(observation.cycleGeneration, 4);
      assert.deepStrictEqual(observation.fingerprint, ["acme/demo", 63, "a".repeat(64)]);
      assert.deepStrictEqual(observation.changedAt, Option.some(DateTime.makeUnsafe(updatedAt)));
      assert.deepStrictEqual(observation.revision, Option.none());
      assert.deepStrictEqual(observation.loops, Option.none());
      assert.strictEqual(observation.revokeScope, "all");
    }),
  );

  it.effect("pins each state of a pull request to its head commit", () =>
    Effect.gen(function* () {
      for (const digit of ["a", "b"]) {
        const sha = digit.repeat(40);
        const observation = yield* observe("pr", digit.repeat(64), {
          number: 63,
          updatedAt,
          headRefOid: sha,
        });
        assert.deepStrictEqual(
          observation.revision,
          Option.some(RepositoryRevision.make(CommitSha.make(sha))),
        );
        assert.strictEqual(observation.revokeScope, "all");
      }
    }),
  );

  it.effect("revokes only the runs that aren't the fix while a pull request's head needs one", () =>
    Effect.gen(function* () {
      const sha = "c".repeat(40);
      const observation = yield* observe("pr", "c".repeat(64), {
        number: 63,
        updatedAt,
        headRefOid: sha,
        state: "OPEN",
        merged: false,
        mergeable: "MERGEABLE",
        statusCheckRollup: { state: "FAILURE" },
      });
      assert.deepStrictEqual(observation.revokeScope, { openCiHead: CommitSha.make(sha) });
    }),
  );

  it.effect(
    "fails for a pull request without a full head commit, or an item without updatedAt",
    () =>
      Effect.gen(function* () {
        const head = yield* observe("pr", "d".repeat(64), {
          number: 63,
          updatedAt,
          headRefOid: "missing-head",
        }).pipe(Effect.flip);
        assert.strictEqual(head._tag, "InvalidGitHubResponseError");
        assert.strictEqual(head.operation, "fetch-pull-request-snapshot");

        const changed = yield* observe("issue", "e".repeat(64), { number: 63 }).pipe(Effect.flip);
        assert.strictEqual(changed._tag, "InvalidGitHubResponseError");
        assert.strictEqual(changed.operation, "fetch-issue-snapshot");
      }),
  );
});
