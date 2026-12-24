import { assert, describe, it } from "@effect/vitest";
import { emptyAttemptWindows } from "@usine/core/attempt";
import { CiPassed, CiPolicy } from "@usine/core/ci";
import { CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { harvestFacts } from "@usine/core/step/harvest";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Result } from "effect";
import { Submission } from "../src/engine/submission.ts";
import { RunStore } from "../src/store/store.ts";
import { lifecycleSubmission, noGreenLabels } from "./store/fixtures.ts";
import { withRunStore } from "./store/support.ts";

const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 3600 });

type Push = "a fix" | "a base merge" | "a base merge and a fix";

/** The commits of the base branch and of the branch of pull request 815, with their parents. */
const pullRequest = () => {
  const parents = new Map<CommitSha, ReadonlyArray<CommitSha>>();
  const commit = (...of: ReadonlyArray<CommitSha>) => {
    const sha = CommitSha.make((parents.size + 1).toString(16).padStart(40, "0"));
    parents.set(sha, of);
    return sha;
  };
  let main = commit();
  let head = commit(main);
  const reachable = (from: CommitSha): ReadonlySet<CommitSha> =>
    new Set([from, ...(parents.get(from) ?? []).flatMap((parent) => [...reachable(parent)])]);
  return {
    head: () => head,
    push: (kind: Push) => {
      if (kind !== "a fix") {
        main = commit(main);
        head = commit(head, main);
      }
      if (kind !== "a base merge") head = commit(head);
    },
    /** Returns GitHub's comparison of the base branch with `to`, as harvesting reads it. */
    aheadOfMain: (to: CommitSha) => {
      const onMain = reachable(main);
      const ahead = reachable(to);
      return [...parents]
        .filter(([sha]) => ahead.has(sha) && !onMain.has(sha))
        .map(([sha, of]) => [sha, ...of].join(" "));
    },
  };
};

const submissionAt = (index: number, head: CommitSha, limit: number) => {
  const id = `fix-${index}`;
  return Submission.make({
    ...lifecycleSubmission,
    ciPolicy: Option.some(policy),
    cycleLimit: Option.some(CycleLimit.make(limit)),
    event: Event.make({
      ...lifecycleSubmission.event,
      id: EventId.make(id),
      dedupKey: DedupKey.make(id),
      payload: { headRefOid: head, baseRefName: "main", mergeable: "CONFLICTING" },
    }),
  });
};

/**
 * Admits one fix Run per push with a budget of `limit`, harvests its checkout, and passes its CI.
 * Then submits one more Run with the same budget.
 */
const fixRuns = (limit: number, pushes: ReadonlyArray<Push>) =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      const branch = pullRequest();
      const claim = (index: number, cycleLimit: number) =>
        store.recordAndClaim(
          submissionAt(index, branch.head(), cycleLimit),
          RunId.make(`fix-${index}`),
        );
      for (const [index, kind] of pushes.entries()) {
        const start = branch.head();
        const { result } = yield* claim(index, limit);
        assert(result._tag === "Claimed");
        const started = yield* store.beginAttempt(
          result.runId,
          WorkerName.make("local"),
          "local",
          Option.none(),
        );
        assert(started._tag === "AttemptStarted");
        const { execution } = started;
        branch.push(kind);
        const head = branch.head();
        const pull = {
          number: 815,
          html_url: "https://github.com/basaltbytes/usine/pull/815",
          state: "open",
          merged_at: null,
          head: { sha: head, ref: "change", repo: { id: 1, full_name: "basaltbytes/usine" } },
          base: { repo: { id: 1 } },
        };
        const harvest = yield* harvestFacts(
          {
            attemptId: execution.attempt.id,
            repository: execution.repository,
            revision: execution.revision,
            baseCommit: start,
            payload: execution.event.payload,
            preparedAt: Option.none(),
            botLogin: Option.none(),
            agent: execution.agent,
            requiresCi: execution.requiresCi,
          },
          (_command, [name, path = ""]) => {
            const compared = /\/compare\/main\.\.\.(\w+)/u.exec(path)?.[1];
            if (compared !== undefined)
              return Effect.succeed(branch.aheadOfMain(CommitSha.make(compared)));
            if (name === "api") return Effect.succeed([jsonKey([pull])]);
            if (name === "ls-remote") return Effect.succeed([`${head}\trefs/heads/change`]);
            if (name === "rev-parse") return Effect.succeed([head]);
            return Effect.succeed(name === "branch" ? ["change"] : []);
          },
          Effect.succeed(emptyAttemptWindows),
        );
        const decision = yield* store.finishAttempt(
          execution.attempt,
          Result.succeed(StepResult.make({ message: "Pushed.", ...harvest })),
          "UnlessUnmatched",
          noGreenLabels,
        );
        assert(decision._tag === "RunAwaitingCi");
        yield* store.settleCi(result.runId, head, CiPassed.make());
      }
      const next = yield* claim(pushes.length, limit);
      return next.result;
    }),
  );

describe("the cycle of a fix Run that only merges the base branch", () => {
  it.live("is refunded, so the next fix Run is admitted after two charged Runs", () =>
    Effect.gen(function* () {
      const pushes = ["a fix", "a fix", "a base merge"] as const;
      const admitted = yield* fixRuns(3, pushes);
      assert.strictEqual(admitted._tag, "Claimed");

      const blocked = yield* fixRuns(3, [...pushes, "a fix"]);
      assert(blocked._tag === "CycleBlocked");
      const [counts] = blocked.ask.counts;
      assert.strictEqual(counts.admitted, 3);
      assert.strictEqual(counts.refunded, 1);
    }),
  );

  it.live("stays charged when the Run also pushes another commit", () =>
    Effect.gen(function* () {
      const blocked = yield* fixRuns(2, [
        "a base merge",
        "a base merge and a fix",
        "a base merge and a fix",
      ]);
      assert(blocked._tag === "CycleBlocked");
      const [counts] = blocked.ask.counts;
      assert.strictEqual(counts.admitted, 2);
      assert.strictEqual(counts.refunded, 1);
    }),
  );

  it.live("is charged from the fourth base merge on the Item", () =>
    Effect.gen(function* () {
      const merges = ["a base merge", "a base merge", "a base merge"] as const;
      const fourth = yield* fixRuns(1, merges);
      assert.strictEqual(fourth._tag, "Claimed");

      const blocked = yield* fixRuns(1, [...merges, "a base merge"]);
      assert(blocked._tag === "CycleBlocked");
      const [counts] = blocked.ask.counts;
      assert.strictEqual(counts.admitted, 1);
      assert.strictEqual(counts.refunded, 3);
    }),
  );
});
