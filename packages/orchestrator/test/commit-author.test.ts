import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { WorkerName } from "@usine/core/worker";
import { AppSlug, GitHubApiError } from "@usine/github/github-app";
import { AppWriter } from "@usine/github/identity";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { commitAuthorOf } from "../src/scheduler/commit-author.ts";
import { testWriterAccount } from "./support/github-app.ts";

const attempt = {
  attemptId: AttemptId.make("run-1/execute/1"),
  worker: WorkerName.make("local"),
};

/** An identity whose reads of its account fail with each of `statuses` in turn, then succeed. */
const failing = (statuses: ReadonlyArray<number>) => {
  let reads = 0;
  const writer = Effect.suspend(() => {
    const status = statuses[reads];
    reads += 1;
    return status === undefined
      ? Effect.succeed(
          AppWriter.make({ slug: AppSlug.make("usine-test"), account: testWriterAccount }),
        )
      : Effect.fail(
          GitHubApiError.make({
            operation: "read-bot-account",
            status: Option.some(status),
            message: `GitHub answered with status ${status}.`,
          }),
        );
  });
  return { identity: { writer }, reads: () => reads };
};

it.effect("reads the commit author again after a temporary error of a reattachment", () =>
  Effect.gen(function* () {
    const { identity } = failing([502, 502]);
    const reading = yield* commitAuthorOf(identity, attempt, true).pipe(Effect.forkChild);
    yield* TestClock.adjust("3 seconds");
    const author = yield* Fiber.join(reading);
    assert.deepStrictEqual(author, testWriterAccount);
  }),
);

it.effect.each([
  {
    read: "a refused read of a reattachment",
    status: 403,
    reattach: true,
    failure: "AgentFailure",
  },
  { read: "a failed read of a first start", status: 502, reattach: false, failure: "InfraFailure" },
])("fails the Attempt at once on $read", ({ status, reattach, failure }) =>
  Effect.gen(function* () {
    const { identity, reads } = failing([status]);
    const error = yield* commitAuthorOf(identity, attempt, reattach).pipe(Effect.flip);
    assert.strictEqual(error._tag, failure);
    assert.strictEqual(reads(), 1);
  }),
);
