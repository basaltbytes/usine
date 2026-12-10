import { assert, it } from "@effect/vitest";
import { GitHubApiError } from "@usine/github/github-app";
import { type GitHubPolling, RepositoryLabelCatalog } from "@usine/github/polling";
import { Effect, Layer, Option, Ref } from "effect";
import { GitHubAccess } from "../src/github-access/github-access.ts";
import { PollingTriggers } from "../src/plugins/bundled/github/polling-triggers.ts";
import { pollingTestLayer, unmovedBaseRefHead } from "./support/polling.ts";
import { instance } from "./support/task.ts";

/** A GitHub that answers the repository's changes with `status`. */
const refusingGitHub = (status: number): GitHubPolling["Service"] => ({
  itemLabels: () => Effect.die("unused item labels"),
  baseRefHead: unmovedBaseRefHead,
  missingIssues: () => Effect.succeed([]),
  labels: () =>
    Effect.succeed(RepositoryLabelCatalog.make({ labels: [], entityTag: Option.none() })),
  snapshot: () => Effect.die("no Items"),
  changes: () =>
    Effect.fail(
      GitHubApiError.make({
        operation: "poll-repository-changes",
        status: Option.some(status),
        message: `GitHub returned HTTP status ${status}`,
      }),
    ),
});

it.effect("polling finds the access check and hints it when GitHub refuses a request", () =>
  Effect.gen(function* () {
    const hints = yield* Ref.make(0);
    const access = Layer.succeed(GitHubAccess)({
      latest: Effect.succeedNone,
      failure: Effect.succeedNone,
      check: Effect.die("polling never checks"),
      hint: Ref.update(hints, (count) => count + 1),
      explain: () => Effect.die("polling never explains"),
    });
    const fixtureInstance = yield* instance;
    for (const [status, expected] of [
      [503, 0],
      [404, 1],
    ] as const) {
      yield* Ref.set(hints, 0);
      yield* Effect.flatMap(PollingTriggers, (polling) => polling.poll(fixtureInstance)).pipe(
        Effect.provide(pollingTestLayer(refusingGitHub(status)).pipe(Layer.provide(access))),
      );
      const count = yield* Ref.get(hints);
      assert.strictEqual(count, expected, `HTTP ${status}`);
    }
  }),
);
