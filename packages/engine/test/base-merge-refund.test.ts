import { assert, describe, it } from "@effect/vitest";
import { emptyAttemptWindows } from "@usine/core/attempt";
import { ObservedCheckName } from "@usine/core/check-run";
import { CiPassed, CiPolicy, type CiResolution, CiTimedOut } from "@usine/core/ci";
import {
  BaseBranchFailsRefund,
  BaseMergeRefund,
  CycleLimit,
  CycleRefund,
} from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { harvestFacts } from "@usine/core/step/harvest";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { plainRetry } from "../src/engine/retry.ts";
import { Submission } from "../src/engine/submission.ts";
import { RunStore } from "../src/store/store.ts";
import { lifecycleSubmission, noGreenLabels } from "./store/fixtures.ts";
import { withRestartableStore, withRunStore } from "./store/support.ts";

const FIX = LoopName.make("fix");
const policy = CiPolicy.make({ fixLoop: FIX, timeoutSeconds: 3600 });
const timedOut = CiTimedOut.make({ message: "CI did not finish" });

type Push = "nothing" | "a fix" | "a base merge" | "a base merge and a fix";

const urlOf = (number: number) => `https://github.com/basaltbytes/usine/pull/${number}`;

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
  const pushesToMain: Array<string> = [];
  const reachable = (from: CommitSha): ReadonlySet<CommitSha> =>
    new Set([from, ...(parents.get(from) ?? []).flatMap((parent) => [...reachable(parent)])]);
  return {
    head: () => head,
    main: () => main,
    push: (kind: Push) => {
      if (kind === "a base merge" || kind === "a base merge and a fix") {
        const before = main;
        main = commit(before);
        pushesToMain.unshift(`${before} ${main}`);
        head = commit(head, main);
      }
      if (kind === "a fix" || kind === "a base merge and a fix") head = commit(head);
    },
    /** Returns GitHub's comparison of the base branch with `to`, as harvesting reads it. */
    aheadOfMain: (to: CommitSha) => {
      const onMain = reachable(main);
      const ahead = reachable(to);
      return [...parents]
        .filter(([sha]) => ahead.has(sha) && !onMain.has(sha))
        .map(([sha, of]) => [sha, ...of].join(" "));
    },
    /** Returns GitHub's activity of the base branch, as harvesting reads it. */
    pushesToMain: () => [...pushesToMain],
  };
};
type Branch = ReturnType<typeof pullRequest>;

interface Claim {
  readonly limit: number;
  readonly loop?: LoopName;
  readonly item?: string;
  readonly ciRefund?: Submission["ciRefund"];
}

/** Submits an Event for the current head of `branch` and claims its Run, `id`. */
const claim = Effect.fn("test.claim")(function* (
  id: string,
  branch: Branch,
  { limit, loop = FIX, item = "pr-815", ciRefund = Option.none() }: Claim,
) {
  const { result } = yield* (yield* RunStore).recordAndClaim(
    Submission.make({
      ...lifecycleSubmission,
      loop,
      itemKey: ItemKey.make(item),
      ciPolicy: Option.some(policy),
      cycleLimit: Option.some(CycleLimit.make(limit)),
      ciRefund,
      event: Event.make({
        ...lifecycleSubmission.event,
        id: EventId.make(id),
        dedupKey: DedupKey.make(id),
        payload: {
          url: urlOf(815),
          headRefOid: branch.head(),
          baseRefName: "main",
          mergeable: "CONFLICTING",
        },
      }),
    }),
    RunId.make(id),
  );
  return result;
});

/**
 * Runs the next Attempt of `id`: pushes `kind` to `branch`, harvests the checkout, and settles CI
 * with `resolution`. `open` are the open pull requests of the pushed branch.
 */
const attempt = Effect.fn("test.attempt")(function* (
  id: string,
  branch: Branch,
  kind: Push,
  {
    resolution = CiPassed.make(),
    open = [815],
  }: { readonly resolution?: CiResolution; readonly open?: ReadonlyArray<number> } = {},
) {
  const store = yield* RunStore;
  const runId = RunId.make(id);
  const baseCommit = branch.head();
  const started = yield* store.beginAttempt(
    runId,
    WorkerName.make("local"),
    "local",
    Option.none(),
  );
  assert(started._tag === "AttemptStarted");
  const { execution } = started;
  branch.push(kind);
  const head = branch.head();
  const harvest = yield* harvestFacts(
    {
      attemptId: execution.attempt.id,
      repository: execution.repository,
      revision: execution.revision,
      baseCommit,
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
      if (path.includes("/activity?")) return Effect.succeed(branch.pushesToMain());
      if (name === "api")
        return Effect.succeed([
          jsonKey(
            open.map((number) => ({
              number,
              html_url: urlOf(number),
              state: "open",
              merged_at: null,
              head: { sha: head, ref: "change", repo: { id: 1, full_name: "basaltbytes/usine" } },
              base: { repo: { id: 1 } },
            })),
          ),
        ]);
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
  const settled = yield* store.settleCi(runId, head, resolution);
  assert.isTrue(settled);
});

const RefundRow = Schema.Struct({
  refund: CycleRefund.pipe(Schema.fromJsonString, Schema.NullOr),
});
const decodeRefunds = Schema.decodeUnknownEffect(Schema.NonEmptyArray(RefundRow));

/** Reads the refund stored with the reservation of Run `id`, or `null` for a charged Run. */
const refundOf = Effect.fn("test.refundOf")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql`SELECT refund_json AS refund FROM usine_cycle_reservations WHERE run_id = ${id}`;
  const [{ refund }] = yield* decodeRefunds(rows);
  return refund;
});

/**
 * Admits one fix Run per push with a budget of `limit` and passes its CI. Then submits one more Run
 * with the same budget.
 */
const fixRuns = (limit: number, pushes: ReadonlyArray<Push>, open?: ReadonlyArray<number>) =>
  withRunStore(
    Effect.gen(function* () {
      const branch = pullRequest();
      for (const [index, kind] of pushes.entries()) {
        const id = `fix-${index}`;
        assert.strictEqual((yield* claim(id, branch, { limit }))._tag, "Claimed");
        yield* attempt(id, branch, kind, open === undefined ? {} : { open });
      }
      return yield* claim("next", branch, { limit });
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

  it.live.each([
    { push: "another pull request's branch", open: [816], next: "CycleBlocked" },
    { push: "a branch that another pull request shares", open: [814, 815], next: "Claimed" },
  ])("depends on the pull request that started the Run for a push to $push", ({ open, next }) =>
    Effect.gen(function* () {
      const result = yield* fixRuns(1, ["a base merge"], open);
      assert.strictEqual(result._tag, next);
    }),
  );

  it.live.each([
    { push: "a fix", next: "CycleBlocked" },
    { push: "a base merge", next: "Claimed" },
    { push: "nothing", next: "Claimed" },
  ] as const)("is decided again when a retry after a restart pushes $push", ({ push, next }) =>
    withRestartableStore((store) =>
      Effect.gen(function* () {
        const branch = pullRequest();
        const earlier = yield* Effect.gen(function* () {
          yield* claim("earlier", branch, { limit: 1 });
          yield* attempt("earlier", branch, "a base merge");
          const refund = yield* refundOf("earlier");
          assert.deepStrictEqual(refund, BaseMergeRefund.make({ base: branch.main() }));

          yield* claim("fix", branch, { limit: 1 });
          yield* attempt("fix", branch, "a base merge", { resolution: timedOut });
          const merged = yield* refundOf("fix");
          assert.deepStrictEqual(merged, BaseMergeRefund.make({ base: branch.main() }));
          return refund;
        }).pipe(Effect.provide(store));
        yield* Effect.gen(function* () {
          yield* (yield* RunStore).retry(RunId.make("fix"), plainRetry, Option.none());
        }).pipe(Effect.provide(store));
        yield* Effect.gen(function* () {
          const reopened = yield* refundOf("fix");
          assert.isNull(reopened);
          const kept = yield* refundOf("earlier");
          assert.deepStrictEqual(kept, earlier);
          yield* attempt("fix", branch, push);
          assert.strictEqual((yield* claim("next", branch, { limit: 1 }))._tag, next);
        }).pipe(Effect.provide(store));
      }),
    ),
  );

  it.live("keeps the refund of a CI fix after a base merge and after a retry", () =>
    withRunStore(
      Effect.gen(function* () {
        const branch = pullRequest();
        const refund = BaseBranchFailsRefund.make({
          base: branch.main(),
          checks: [ObservedCheckName.make("lint")],
        });
        yield* claim("fix", branch, { limit: 1, ciRefund: Option.some(refund) });
        yield* attempt("fix", branch, "a base merge", { resolution: timedOut });
        const afterMerge = yield* refundOf("fix");
        assert.deepStrictEqual(afterMerge, refund);

        yield* (yield* RunStore).retry(RunId.make("fix"), plainRetry, Option.none());
        yield* attempt("fix", branch, "a fix");
        const afterRetry = yield* refundOf("fix");
        assert.deepStrictEqual(afterRetry, refund);
      }),
    ),
  );

  it.live("is refunded when another Item or another Loop used its three refunds", () =>
    withRunStore(
      Effect.gen(function* () {
        const merge = Effect.fn("test.merge")(function* (
          id: string,
          branch: Branch,
          of: Pick<Claim, "loop" | "item"> = {},
        ) {
          assert.strictEqual((yield* claim(id, branch, { ...of, limit: 9 }))._tag, "Claimed");
          yield* attempt(id, branch, "a base merge");
          return yield* refundOf(id);
        });
        const branch = pullRequest();
        for (const id of ["first", "second", "third"]) {
          const refund = yield* merge(id, branch);
          assert.deepStrictEqual(refund, BaseMergeRefund.make({ base: branch.main() }));
        }
        const fourth = yield* merge("fourth", branch);
        assert.isNull(fourth);
        const otherLoop = yield* merge("other-loop", branch, { loop: LoopName.make("rebase") });
        assert.deepStrictEqual(otherLoop, BaseMergeRefund.make({ base: branch.main() }));
        const other = pullRequest();
        const otherItem = yield* merge("other-item", other, { item: "pr-816" });
        assert.deepStrictEqual(otherItem, BaseMergeRefund.make({ base: other.main() }));
      }),
    ),
  );
});
