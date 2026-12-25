import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { PermissionGrant, ProjectScope, RequestPermissions } from "@usine/core/access";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import {
  AttemptRunning,
  BranchPattern,
  type MergeMethod,
  MergeMethodNotAllowed,
  MethodChanged,
  NoMethod,
  ReleasePullRequest,
} from "@usine/core/merge";
import { mergeRefusalReason } from "@usine/api/messages";
import { ProjectId } from "@usine/core/project";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import type { PullRequestMergeRecord } from "@usine/engine/pull-request-merges";
import { GitHubRateLimitError } from "@usine/github/github-app";
import { GitHubMergeRefusedError, GitHubMerges, MergeCandidate } from "@usine/github/merge";
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import { PullRequestMerge } from "@usine/api/task";
import { mergeDecision, mergeMethod } from "../src/operator/merge/decision.ts";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { PullRequestMerger } from "../src/operator/merge/merger.ts";
import { repositoryScope } from "../src/operator/access.ts";
import { accessDenied } from "../src/operator/can.ts";
import { refused } from "@usine/core/can";
import { OverviewReader } from "../src/operator/overview/overview.ts";
import { RunUsageReader } from "../src/operator/usage/usage.ts";
import { LoopMatches } from "../src/loop-matches.ts";
import { TaskReader } from "../src/operator/task/task.ts";
import { RefreshHint } from "@usine/plugin/source";
import { pullRequestStreamName } from "@usine/github/items";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { refreshingSourcesLayer } from "./support/sources.ts";
import { memoryMergeRecords } from "./support/merges.ts";
import { noStepOutputs } from "./support/step-outputs.ts";
import {
  attempt,
  instance,
  readTaskSummary,
  repository,
  runs,
  summary,
  taskReads,
} from "./support/task.ts";

const head = CommitSha.make("a".repeat(40));
const merged = CommitSha.make("b".repeat(40));
const pullRequest = GitHubItemNumber.make(42);

const candidate = (fields: Partial<MergeCandidate> = {}) =>
  MergeCandidate.make({
    state: "open",
    draft: false,
    headBranch: "fix/42",
    head,
    branchHead: head,
    crossRepository: false,
    mergeable: "mergeable",
    checks: "success",
    methods: ["merge", "squash", "rebase"],
    deleteBranchOnMerge: false,
    ...fields,
  });

/** The fixture's Runs, none of which runs or is about to. */
const settled = runs.filter(
  ({ run }) => run.state._tag !== "Running" && run.state._tag !== "Queued",
);

const context = {
  expected: Option.some(head),
  confirmed: Option.none<MergeMethod>(),
  releaseBranches: [],
  active: [],
  configured: Option.none<MergeMethod>(),
};

const refusalOf = (decision: ReturnType<typeof mergeDecision>) =>
  Result.getFailure(decision).pipe(Option.getOrUndefined);

describe("mergeDecision", () => {
  it.each([
    [{ state: "merged" as const }, "PullRequestNotOpen"],
    [{ state: "closed" as const }, "PullRequestNotOpen"],
    [
      { head: CommitSha.make("c".repeat(40)), branchHead: CommitSha.make("c".repeat(40)) },
      "HeadMoved",
    ],
    [{ branchHead: CommitSha.make("c".repeat(40)) }, "HeadMoved"],
    [{ headBranch: "changeset-release/main" }, "ReleasePullRequest"],
    [{ draft: true }, "DraftPullRequest"],
    [{ mergeable: "conflicting" as const }, "MergeConflict"],
    [{ mergeable: "unknown" as const }, "MergeabilityUnknown"],
    [{ checks: "none" as const }, "ChecksMissing"],
    [{ checks: "pending" as const }, "ChecksPending"],
    [{ checks: "failure" as const }, "ChecksFailed"],
  ])("refuses %o with %s", (fields, tag) => {
    const decision = mergeDecision(candidate(fields), {
      ...context,
      releaseBranches: [BranchPattern.make("changeset-release/*")],
    });
    assert.strictEqual(refusalOf(decision)?._tag, tag);
  });

  it.each(["Queued", "Running"] as const)("refuses while a run of the task is %s", (state) => {
    const decision = mergeDecision(candidate(), {
      ...context,
      active: [{ id: RunId.make("run-1"), state }],
    });
    assert.deepStrictEqual(
      refusalOf(decision),
      AttemptRunning.make({ runId: RunId.make("run-1"), state }),
    );
  });

  it("merges with the configured method, else squash when allowed, else merge, else rebase", () => {
    assert.deepStrictEqual(mergeDecision(candidate(), context), Result.succeed("squash"));
    assert.deepStrictEqual(
      mergeMethod(candidate({ methods: ["squash"] }), Option.none()),
      Option.some("squash"),
    );
    assert.deepStrictEqual(
      mergeMethod(candidate({ methods: ["merge", "rebase"] }), Option.none()),
      Option.some("merge"),
    );
    assert.deepStrictEqual(
      mergeMethod(candidate({ methods: ["rebase"] }), Option.none()),
      Option.some("rebase"),
    );
    assert.deepStrictEqual(
      mergeDecision(candidate(), { ...context, configured: Option.some("rebase") }),
      Result.succeed("rebase"),
    );
    const refusal = refusalOf(
      mergeDecision(candidate({ methods: ["squash"] }), {
        ...context,
        configured: Option.some("merge"),
      }),
    );
    assert.deepStrictEqual(refusal, MergeMethodNotAllowed.make({ method: "merge" }));
  });

  it("refuses with NoMethod when nothing is configured and the repository allows no method", () => {
    const refusal = refusalOf(mergeDecision(candidate({ methods: [] }), context));
    assert.deepStrictEqual(refusal, NoMethod.make({}));
    assert(refusal !== undefined);
    assert.strictEqual(mergeRefusalReason(refusal).code, "merge.no_method");
  });
});

interface Fixture {
  readonly candidate: MergeCandidate;
  readonly refuse?: boolean;
  /** When set, GitHub rate-limits the merge until this time, in epoch milliseconds. */
  readonly rateLimitedUntil?: number;
  /** Runs while GitHub merges, before it answers. */
  readonly merging?: Effect.Effect<void>;
  readonly runs?: typeof runs;
  readonly instance?: LoadedInstance;
}

/** Runs `use` with a merger over the Task fixture, a GitHub fake, and in-memory merge records. */
const withMerger = <A, E>(
  fixture: Fixture,
  use: (
    merger: PullRequestMerger["Service"],
    instance: LoadedInstance,
  ) => Effect.Effect<A, E, GitHubBackoff>,
) =>
  Effect.gen(function* () {
    const loaded = fixture.instance ?? (yield* instance);
    const requested = yield* Ref.make<ReadonlyArray<string>>([]);
    const overviewReads = yield* Ref.make(0);
    const records: Array<PullRequestMergeRecord> = [];
    const merges: Array<{ readonly head: CommitSha; readonly method: MergeMethod }> = [];
    const deleted: Array<{ readonly branch: string; readonly head: CommitSha }> = [];
    const hints: Array<RefreshHint> = [];
    const gitHubReads: Array<GitHubItemNumber> = [];
    const github = Layer.succeed(GitHubMerges)({
      candidate: (_repository, number) =>
        Effect.sync(() => gitHubReads.push(number)).pipe(Effect.as(fixture.candidate)),
      merge: (_repository, _number, mergedHead, method) =>
        fixture.rateLimitedUntil !== undefined
          ? Effect.fail(
              GitHubRateLimitError.make({
                operation: "merge-pull-request",
                retryAt: DateTime.makeUnsafe(fixture.rateLimitedUntil),
                message: "GitHub API rate limit exceeded",
              }),
            )
          : fixture.refuse === true
            ? Effect.fail(
                GitHubMergeRefusedError.make({
                  status: 405,
                  message: "Required status check is expected.",
                }),
              )
            : (fixture.merging ?? Effect.void).pipe(
                Effect.andThen(Effect.sync(() => merges.push({ head: mergedHead, method }))),
                Effect.as(merged),
              ),
      deleteBranch: (_repository, branch, tip) =>
        Effect.sync(() => deleted.push({ branch, head: tip })).pipe(Effect.as(true)),
    });
    const polling = refreshingSourcesLayer((_stream, hint) =>
      Effect.sync(() => {
        hints.push(hint);
      }),
    );
    const reads = taskReads(
      requested,
      [],
      undefined,
      fixture.runs ?? settled,
      memoryMergeRecords(records),
    );
    const tasks = TaskReader.layer.pipe(
      Layer.updateService(OverviewReader, (overview) => ({
        read: (instance) =>
          Ref.update(overviewReads, (n) => n + 1).pipe(Effect.andThen(overview.read(instance))),
      })),
      Layer.provide(
        OverviewReader.layer.pipe(
          Layer.provide(Layer.mergeAll(RunUsageReader.layer, LoopMatches.layer)),
        ),
      ),
    );
    const result = yield* Effect.gen(function* () {
      const merger = yield* PullRequestMerger;
      return yield* use(merger, loaded);
    }).pipe(
      Effect.provide(
        PullRequestMerger.layer.pipe(
          Layer.provide(tasks),
          Layer.provide(Layer.mergeAll(github, polling)),
          Layer.provideMerge(reads),
          Layer.provide(noStepOutputs),
        ),
      ),
      Effect.provideService(ActingMember, Option.some(OperatorLogin.make("octocat"))),
    );
    return {
      result,
      records,
      merges,
      deleted,
      hints,
      loaded,
      gitHubReads,
      overviewReads: yield* Ref.get(overviewReads),
    } as const;
  });

const request = PullRequestMerge.make({ repository, pullRequest, head });

describe("PullRequestMerger", () => {
  it.effect(
    "merges at the read head, records the merge, deletes the branch, and hints a refresh",
    () =>
      Effect.gen(function* () {
        const { result, records, merges, deleted, hints } = yield* withMerger(
          { candidate: candidate() },
          (merger, loaded) => merger.merge(loaded, request),
        );
        assert.deepInclude(result, {
          pullRequest,
          method: "squash",
          head,
          commit: merged,
          branchDeleted: true,
        });
        assert.deepStrictEqual(merges, [{ head, method: "squash" }]);
        assert.deepStrictEqual(deleted, [{ branch: "fix/42", head }]);
        assert.deepStrictEqual(
          records.map(({ pullRequest, mergedBy, commit }) => ({ pullRequest, mergedBy, commit })),
          [{ pullRequest, mergedBy: "octocat", commit: merged }],
        );
        assert.deepStrictEqual(hints, [
          RefreshHint.Item({
            repository,
            stream: pullRequestStreamName,
            item: gitHubItemKey(repository, pullRequest),
          }),
        ]);
      }),
  );

  it.effect(
    "keeps a fork's branch, and leaves the deletion to GitHub when the repository sets it",
    () =>
      Effect.gen(function* () {
        const fork = yield* withMerger(
          { candidate: candidate({ crossRepository: true }) },
          (merger, loaded) => merger.merge(loaded, request),
        );
        assert.isFalse(fork.result.branchDeleted);
        assert.deepStrictEqual(fork.deleted, []);
        const forkOfDeleting = yield* withMerger(
          { candidate: candidate({ crossRepository: true, deleteBranchOnMerge: true }) },
          (merger, loaded) => merger.merge(loaded, request),
        );
        assert.isFalse(forkOfDeleting.result.branchDeleted);
        assert.deepStrictEqual(forkOfDeleting.deleted, []);
        const own = yield* withMerger(
          { candidate: candidate({ deleteBranchOnMerge: true }) },
          (merger, loaded) => merger.merge(loaded, request),
        );
        assert.isTrue(own.result.branchDeleted);
        assert.deepStrictEqual(own.deleted, []);
      }),
  );

  it.effect("refuses a head that moved without merging, and names the reason", () =>
    Effect.gen(function* () {
      const moved = CommitSha.make("c".repeat(40));
      const { result, merges, records } = yield* withMerger(
        { candidate: candidate({ head: moved, branchHead: moved }) },
        (merger, loaded) => Effect.flip(merger.merge(loaded, request)),
      );
      assert.strictEqual(result._tag, "MergeRefusedError");
      assert.include(result.message, `The head moved from ${"a".repeat(40)} to ${"c".repeat(40)}.`);
      assert.deepStrictEqual(merges, []);
      assert.deepStrictEqual(records, []);
    }),
  );

  it.effect("refuses a branch that runs ahead of the pull request head, and keeps it", () =>
    Effect.gen(function* () {
      const pushed = CommitSha.make("c".repeat(40));
      const { result, merges, deleted } = yield* withMerger(
        { candidate: candidate({ branchHead: pushed }) },
        (merger, loaded) => Effect.flip(merger.merge(loaded, request)),
      );
      assert.strictEqual(result._tag, "MergeRefusedError");
      assert.include(result.message, `The head moved from ${"a".repeat(40)} to ${"c".repeat(40)}.`);
      assert.deepStrictEqual(merges, []);
      assert.deepStrictEqual(deleted, []);
    }),
  );

  it.effect.each([
    { state: RunState.Running.make(), refusal: "Running" as const },
    { state: RunState.Queued.make(), refusal: "Queued" as const },
  ])("refuses while a run of the pull request's task is $refusal", ({ state, refusal }) =>
    Effect.gen(function* () {
      const active = summary(
        "run-implement",
        40,
        "implement",
        state,
        "2026-10-04T09:00:00.000Z",
        (runId) => [attempt(runId, 1, "2026-10-04T09:00:00.000Z", Option.none(), Option.none())],
      );
      const { result } = yield* withMerger(
        { candidate: candidate(), runs: [...settled, active] },
        (merger, loaded) => merger.check(loaded, repository, pullRequest, Option.some(head)),
      );
      assert.deepStrictEqual(
        result.can.merge,
        refused(
          mergeRefusalReason(
            AttemptRunning.make({ runId: RunId.make("run-implement"), state: refusal }),
          ),
        ),
      );
      assert(!result.can.merge.allowed);
      assert.deepStrictEqual(result.can.merge.reason.data, {
        runId: "run-implement",
        state: refusal,
      });
      assert.strictEqual(result.can.merge.reason.code, "merge.attempt_running");
      assert.strictEqual(
        result.can.merge.reason.message,
        refusal === "Running"
          ? "An attempt is running on the task, in run run-implement."
          : "An attempt is about to start on the task, in run run-implement.",
      );
    }),
  );

  it.effect("records a merge that GitHub made when the request is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const { result, records, merges } = yield* withMerger(
        {
          candidate: candidate(),
          merging: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
          ),
        },
        (merger, loaded) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(merger.merge(loaded, request));
            yield* Deferred.await(started);
            const interrupted = yield* fiber.pipe(Fiber.interrupt, Effect.forkChild);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(answer, undefined);
            yield* Fiber.join(interrupted);
            return yield* Fiber.await(fiber);
          }),
      );
      assert.isTrue(Exit.hasInterrupts(result));
      assert.deepStrictEqual(merges, [{ head, method: "squash" }]);
      assert.deepStrictEqual(
        records.map(({ commit, mergedBy }) => ({ commit, mergedBy })),
        [{ commit: merged, mergedBy: "octocat" }],
      );
    }),
  );

  it.effect(
    "uses the merge method and release branches of the pull request's own repository and project",
    () =>
      Effect.gen(function* () {
        const base = yield* instance;
        const other = "basaltbytes/other";
        const lanes = [
          { name: "In review", sources: [{ label: "ready-for-review" }, { state: "pr-open" }] },
          { name: "Done", sources: [{ state: "issue-closed" }, { state: "pr-merged" }] },
        ] as const;
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 2,
          repos: [
            { name: other, merge_method: "merge" },
            { name: repository, merge_method: "rebase" },
          ],
          projects: [
            {
              id: "other",
              name: "Other",
              repositories: [other],
              lanes,
              release_branches: ["fix/*"],
            },
            {
              id: "reader",
              name: "Reader",
              repositories: [repository],
              lanes,
              release_branches: ["changeset-release/*"],
            },
          ],
        });
        const loaded = LoadedInstance.make({ ...base, config });
        const merging = yield* withMerger(
          { candidate: candidate(), instance: loaded },
          (merger, current) => merger.merge(current, request),
        );
        assert.strictEqual(merging.result.method, "rebase");
        assert.deepStrictEqual(merging.merges, [{ head, method: "rebase" }]);
        const release = yield* withMerger(
          { candidate: candidate({ headBranch: "changeset-release/main" }), instance: loaded },
          (merger, current) => Effect.flip(merger.merge(current, request)),
        );
        assert.deepStrictEqual(
          release.result._tag === "MergeRefusedError" ? release.result.refusal : undefined,
          ReleasePullRequest.make({
            branch: "changeset-release/main",
            pattern: BranchPattern.make("changeset-release/*"),
          }),
        );
        // The log's text, without the sentence's Markdown escapes.
        assert.include(
          release.result.message,
          "matches the release branch pattern changeset-release/*, which usine never merges.",
        );
        assert.deepStrictEqual(release.merges, []);
      }),
  );

  it.effect("returns GitHub's refusal, such as a branch protection rule", () =>
    Effect.gen(function* () {
      const { result, records } = yield* withMerger(
        { candidate: candidate(), refuse: true },
        (merger, loaded) => Effect.flip(merger.merge(loaded, request)),
      );
      assert.strictEqual(result._tag, "GitHubMergeRefusedError");
      assert.deepStrictEqual(records, []);
    }),
  );

  it.effect("moves the instance's GitHub backoff when GitHub rate-limits the merge", () =>
    Effect.gen(function* () {
      const { result, records } = yield* withMerger(
        { candidate: candidate(), rateLimitedUntil: 120_000 },
        (merger, loaded) =>
          Effect.gen(function* () {
            const refusal = yield* Effect.flip(merger.merge(loaded, request));
            const until = yield* (yield* GitHubBackoff).until;
            return { refusal: refusal._tag, until };
          }),
      );
      assert.deepStrictEqual(result, { refusal: "GitHubRateLimitError", until: 120_000 });
      assert.deepStrictEqual(records, []);
    }),
  );

  it.effect(
    "refuses a member with operate and without maintain with access.denied, before it reads GitHub",
    () =>
      Effect.gen(function* () {
        const { result, gitHubReads, loaded } = yield* withMerger(
          { candidate: candidate() },
          (merger, loaded) =>
            merger.check(loaded, repository, pullRequest, Option.some(head)).pipe(
              Effect.provideService(
                RequestPermissions,
                (["read", "operate"] as const).map((permission) =>
                  PermissionGrant.make({ permission, scope: repositoryScope(loaded, repository) }),
                ),
              ),
            ),
        );
        assert.deepStrictEqual(gitHubReads, []);
        assert.strictEqual(result.head, null);
        assert(!result.can.merge.allowed);
        assert.strictEqual(result.can.merge.reason.code, "access.denied");
        assert.deepStrictEqual(
          result.can.merge,
          refused(
            accessDenied(
              "maintain",
              repositoryScope(loaded, repository),
              "operator.mergePullRequest",
            ),
          ),
        );
      }),
  );

  it.effect("gives merge.head_moved from the check and the merge for the same moved head", () =>
    Effect.gen(function* () {
      const moved = candidate({ head: CommitSha.make("c".repeat(40)) });
      const checked = yield* withMerger({ candidate: moved }, (merger, loaded) =>
        merger.check(loaded, repository, pullRequest, Option.some(head)),
      );
      const merged = yield* withMerger({ candidate: moved }, (merger, loaded) =>
        Effect.flip(merger.merge(loaded, request)),
      );
      assert(!checked.result.can.merge.allowed);
      assert.strictEqual(merged.result._tag, "MergeRefusedError");
      assert(merged.result._tag === "MergeRefusedError");
      assert.deepStrictEqual(
        mergeRefusalReason(merged.result.refusal),
        checked.result.can.merge.reason,
      );
      assert.strictEqual(checked.result.can.merge.reason.code, "merge.head_moved");
    }),
  );

  it.effect("gives merge.no_method from the check and the merge when no method is allowed", () =>
    Effect.gen(function* () {
      const methodless = candidate({ methods: [] });
      const checked = yield* withMerger({ candidate: methodless }, (merger, loaded) =>
        merger.check(loaded, repository, pullRequest, Option.some(head)),
      );
      const merged = yield* withMerger({ candidate: methodless }, (merger, loaded) =>
        Effect.flip(merger.merge(loaded, request)),
      );
      assert.strictEqual(checked.result.method, null);
      assert(!checked.result.can.merge.allowed);
      assert.strictEqual(checked.result.can.merge.reason.code, "merge.no_method");
      assert(merged.result._tag === "MergeRefusedError");
      assert.deepStrictEqual(merged.result.refusal, NoMethod.make({}));
      assert.deepStrictEqual(merged.merges, []);
    }),
  );

  it.effect("refuses to merge with another method than the confirmed one, without writing", () =>
    Effect.gen(function* () {
      const checked = yield* withMerger({ candidate: candidate() }, (merger, loaded) =>
        merger.check(loaded, repository, pullRequest, Option.some(head)),
      );
      const confirmed = checked.result.method;
      assert(confirmed !== null);
      const confirming = PullRequestMerge.make({ ...request, method: confirmed });
      const same = yield* withMerger({ candidate: candidate() }, (merger, loaded) =>
        merger.merge(loaded, confirming),
      );
      assert.deepStrictEqual(same.merges, [{ head, method: confirmed }]);

      const { result, merges, records, deleted } = yield* withMerger(
        { candidate: candidate({ methods: ["rebase"] }) },
        (merger, loaded) => Effect.flip(merger.merge(loaded, confirming)),
      );
      assert(result._tag === "MergeRefusedError");
      assert.deepStrictEqual(
        result.refusal,
        MethodChanged.make({ expected: "squash", actual: "rebase" }),
      );
      assert.strictEqual(mergeRefusalReason(result.refusal).code, "merge.method_changed");
      assert.deepStrictEqual(
        { merges, records, deleted },
        { merges: [], records: [], deleted: [] },
      );
    }),
  );

  it.effect("allows a merge that usine would make, with its head and method", () =>
    Effect.gen(function* () {
      const { result, overviewReads } = yield* withMerger(
        { candidate: candidate() },
        (merger, loaded) => merger.check(loaded, repository, pullRequest, Option.some(head)),
      );
      assert.strictEqual(overviewReads, 1);
      assert.deepStrictEqual(
        { head: result.head, method: result.method, can: result.can },
        { head, method: "squash", can: { merge: { allowed: true } } },
      );
    }),
  );

  it.effect("reads the pull request only for a member who can read its repository", () =>
    Effect.gen(function* () {
      const { result, overviewReads } = yield* withMerger(
        { candidate: candidate() },
        (merger, loaded) =>
          merger.check(loaded, repository, pullRequest, Option.none()).pipe(
            Effect.provideService(RequestPermissions, [
              PermissionGrant.make({
                permission: "read",
                scope: ProjectScope.make({ project: ProjectId.make("elsewhere") }),
              }),
            ]),
            Effect.flip,
          ),
      );
      assert.strictEqual(result._tag, "AccessDenied");
      assert.strictEqual(overviewReads, 0);
    }),
  );
});

describe("Task merges", () => {
  it.effect("lists the merges that members made and shows their pull requests as merged", () =>
    Effect.gen(function* () {
      const { records } = yield* withMerger({ candidate: candidate() }, (merger, loaded) =>
        merger.merge(loaded, request),
      );
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      const loaded = yield* instance;
      const task = yield* Effect.gen(function* () {
        const tasks = yield* TaskReader;
        return yield* tasks.summary(loaded, repository, GitHubItemNumber.make(40));
      }).pipe(
        Effect.provide(
          TaskReader.withOverview.pipe(
            Layer.provide(
              taskReads(requested, [], undefined, settled, memoryMergeRecords(records)),
            ),
            Layer.provide(noStepOutputs),
          ),
        ),
      );
      assert.deepStrictEqual(
        task.merges.map(({ pullRequest, mergedBy, method }) => ({ pullRequest, mergedBy, method })),
        [{ pullRequest, mergedBy: "octocat", method: "squash" }],
      );
      assert.strictEqual(
        task.items.find(({ number }) => number === pullRequest)?.state,
        "pr-merged",
      );
      const unmerged = yield* readTaskSummary(40);
      assert.strictEqual(
        unmerged.task.items.find(({ number }) => number === pullRequest)?.state,
        "pr-open",
      );
      assert.deepStrictEqual(unmerged.task.merges, []);
    }),
  );
});
