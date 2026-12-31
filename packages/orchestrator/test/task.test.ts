// @module-tag git
// @module-tag timing
import {
  attempt,
  developer,
  instance,
  items,
  issue,
  taskObservation,
  taskReads,
  observation,
  pullUrl,
  readTask,
  readTaskSummary,
  repository,
  runs,
  succeeded,
  summary,
} from "./support/task.ts";
import { NodeServices } from "@effect/platform-node";
import { harvestFacts } from "@usine/core/step/harvest";
import { jsonKey } from "@usine/core/json-key";
import { emptyAttemptWindows } from "@usine/core/attempt";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { assert, describe, it } from "@effect/vitest";
import { Attempt, AttemptId } from "@usine/core/attempt";
import { AgentFailure } from "@usine/core/attempt/failure";
import { AttemptAwaitingCi, AttemptFailed } from "@usine/core/attempt/outcome";
import { CiHandoff } from "@usine/core/ci";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Step } from "@usine/core/step";
import { PullRequest, StepResult } from "@usine/core/step/result";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import {
  RepositoryLabelProjection,
  RepositoryLabelProjectionReader,
} from "@usine/engine/repository-label-projection";
import { noStepOutputs } from "./support/step-outputs.ts";
import { ProjectionRevision, RunReader, RunSnapshot } from "@usine/engine/run-reader";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { Effect, FileSystem, Layer, Option, Path, Ref, Schema } from "effect";
import { harvestedAttemptChanges } from "../src/operator/task/changes.ts";
import { OperatorObservation } from "../src/operator/operator.ts";
import { ItemEntryCursor } from "@usine/api/task";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";

describe("Task summary", () => {
  it.effect("reads only the card's members from a cached board of 300 items", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      const stored = [
        ...items,
        ...Array.from({ length: 300 - items.length }, (_, i) => issue(i + 100, "Other issue")),
      ];
      const gets: Array<string> = [];
      let lists = 0;
      let revisions = 0;
      let revision = 1;
      const layer = taskObservation.pipe(
        Layer.updateService(ItemProjectionReader, (reader) => ({
          ...reader,
          get: (key) => {
            gets.push(key);
            return reader.get(key);
          },
          list: (repository, options) => {
            lists++;
            return reader.list(repository, options);
          },
        })),
        Layer.updateService(RunReader, (reader) => ({
          ...reader,
          revision: Effect.sync(() => {
            revisions++;
            return Option.some(ProjectionRevision.make(revision));
          }),
        })),
        Layer.provide(taskReads(requested, [], undefined, runs, undefined, stored)),
        Layer.provide(noStepOutputs),
        Layer.provide(fixedInstanceLayer(fixtureInstance)),
      );
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        yield* operator.overview;
        const members = [40, 41, 42].map((n) => gitHubItemKey(repository, n));
        for (const read of [operator.task, operator.taskSummary]) {
          gets.length = 0;
          lists = 0;
          revisions = 0;
          yield* read(repository, GitHubItemNumber.make(42));
          assert.strictEqual(revisions, 1);
          assert.strictEqual(lists, 0);
          assert.sameMembers(gets, members);
          const runKeys = yield* Ref.get(requested);
          assert.sameMembers([...runKeys], members);
        }
        stored.push(issue(500, "New issue"));
        revision++;
        const added = yield* operator.taskSummary(repository, GitHubItemNumber.make(500));
        assert.strictEqual(added.title, "New issue");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads the Runs without reading their results, comments, or commit ranges", () =>
    Effect.gen(function* () {
      const results = yield* readTask(40);
      const summary = yield* readTaskSummary(40);
      assert.strictEqual(results.inspected, results.task.runs.length);
      assert.strictEqual(summary.inspected, 0);
      assert.deepStrictEqual(summary.task.runs, results.task.runs);
      assert.strictEqual(summary.task.runsTotal, results.task.runs.length);
      assert.notProperty(summary.task, "comments");
      assert.notProperty(summary.task, "attemptChanges");
      assert.notProperty(summary.task, "runLanes");
      assert.isNotEmpty(results.task.comments);
    }),
  );
});

describe("Item read", () => {
  it.effect("reads a board Item's stored text and refuses an Item that isn't on the Board", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        const start = ItemEntryCursor.make({ entry: 0, offset: 0 });
        const item = yield* operator.item(repository, GitHubItemNumber.make(41), start);
        assert.strictEqual(item.kind, "pr");
        assert.strictEqual(item.state, "pr-merged");
        assert.deepStrictEqual(
          item.entries.map(({ entry, kind }) => [entry, kind]),
          [[0, "body"]],
        );
        assert.isNull(item.next);
        const missing = yield* operator
          .item(repository, GitHubItemNumber.make(9_999), start)
          .pipe(Effect.flip);
        assert.strictEqual(missing._tag, "BoardItemNotFoundError");
      }).pipe(
        Effect.provide(
          observation(requested).pipe(Layer.provide(fixedInstanceLayer(fixtureInstance))),
        ),
      );
    }),
  );
});

describe("Task view", () => {
  it.effect("links an opened issue to its run and preserves the key without a loaded source", () =>
    Effect.gen(function* () {
      const { task } = yield* readTask(50);
      assert.strictEqual(task.openedBy?.runId, "run-plan");
      assert.strictEqual(task.openedBy?.item.label, gitHubItemKey(repository, 40));
      assert.deepStrictEqual(task.openedBy?.item.url, Option.none());
    }),
  );
  it.effect("keeps what an opening Run did on its own Item out of the issue's history", () =>
    Effect.gen(function* () {
      const results = ({ task }: Effect.Success<ReturnType<typeof readTask>>) => {
        const of = <A extends { readonly runId: RunId }>(entries: ReadonlyArray<A> = []) =>
          entries.filter(({ runId }) => runId === "run-plan").length;
        return {
          pullRequest: task.runs.find(({ id }) => id === "run-plan")?.pullRequestUrl,
          comments: of(task.comments),
          pushes: of(task.attemptChanges),
        };
      };
      const opened = yield* readTask(50);
      assert.deepStrictEqual(results(opened), { pullRequest: null, comments: 0, pushes: 0 });
      // PR #41 also closes #39, so the Run's own Item, #40, isn't the first Item of its task.
      const linked = [...items, issue(39, "Slow reader", [41])];
      const own = yield* readTask(40, repository, [], undefined, linked);
      assert.deepStrictEqual(
        own.task.items.map(({ number }) => number),
        [39, 40, 41, 42],
      );
      assert.deepStrictEqual(results(own), { pullRequest: pullUrl(41), comments: 1, pushes: 1 });
      // The pages after the first come from the summary read.
      const { task: paged } = yield* readTaskSummary(50);
      assert.deepStrictEqual(paged.runs, opened.task.runs);
    }),
  );
  it.effect("names the lane each Run was triggered from, as stored or by its Event's labels", () =>
    Effect.gen(function* () {
      const { task } = yield* readTask(40);
      const lanes = new Map((task.runLanes ?? []).map(({ runId, lane }) => [runId, lane]));
      assert.deepStrictEqual(
        [...lanes.keys()],
        task.runs.map(({ id }) => id),
      );
      // A stored lane name stays after the lane is renamed: the Event's label is now in "Ready".
      assert.strictEqual(lanes.get(RunId.make("run-dev")), "Old name");
      // An Event recorded before lanes were stored takes the current lane that has one of its
      // labels. Label names match without regard to case, as on GitHub.
      assert.strictEqual(lanes.get(RunId.make("run-plan")), "Ready");
      // An Event without labels, such as a schedule tick, has no lane.
      assert.strictEqual(lanes.get(RunId.make("run-fix")), null);
    }),
  );

  it.effect("uses a repository label for a Run without a stored lane or authored lanes", () =>
    Effect.gen(function* () {
      const base = yield* instance;
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
      });
      const catalog = yield* Schema.decodeEffect(RepositoryLabelProjection)({
        repository,
        labels: [{ name: "ready", color: null, description: null }],
      });
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = taskObservation.pipe(
        Layer.updateService(RepositoryLabelProjectionReader, () => ({
          get: () => Effect.succeedSome(catalog),
        })),
        Layer.provide(taskReads(requested)),
        Layer.provide(noStepOutputs),
        Layer.provide(fixedInstanceLayer(LoadedInstance.make({ ...base, config }))),
      );
      const task = yield* OperatorObservation.use((operator) =>
        operator.task(repository, GitHubItemNumber.make(40)),
      ).pipe(Effect.provide(layer));
      assert.strictEqual(task.runLanes?.find(({ runId }) => runId === "run-plan")?.lane, "ready");
    }),
  );

  it.effect("joins an issue and its two pull requests with every Run on them, newest first", () =>
    Effect.gen(function* () {
      const { task } = yield* readTask(40);
      assert.strictEqual(task.number, 40);
      assert.strictEqual(task.title, "Rework the reader");
      assert.strictEqual(
        task.items.find(({ number }) => number === 41)?.pullRequest?.head,
        "a".repeat(40),
      );
      assert.strictEqual(
        task.items.find(({ number }) => number === 41)?.pullRequest?.base,
        "c".repeat(40),
      );
      assert.deepStrictEqual(
        (task.attemptChanges ?? []).map(({ runId, attemptId, pullRequest, base, head }) => ({
          runId,
          attemptId,
          pullRequest,
          base,
          head,
        })),
        [
          {
            runId: "run-plan",
            attemptId: "run-plan/2",
            pullRequest: 41,
            base: "c".repeat(40),
            head: "a".repeat(40),
          },
        ],
      );
      assert.deepStrictEqual(
        task.items.map(({ kind, number, state, conflicting }) => [
          kind,
          number,
          state,
          conflicting,
        ]),
        [
          ["issue", 40, "issue-open", false],
          ["pr", 41, "pr-merged", false],
          ["pr", 42, "pr-open", true],
        ],
      );
      // The open Run on #42 puts the Task in the lane its pull request routes to.
      assert.strictEqual(task.current, gitHubItemKey(repository, 42));
      assert.strictEqual(task.lane.name, "In review");
      assert.deepStrictEqual(
        task.runs.map(({ id, state }) => [id, state._tag]),
        [
          ["run-fix-again", "Running"],
          ["run-fix", "Canceled"],
          ["run-review", "Succeeded"],
          ["run-dev", "Failed"],
          ["run-plan", "Succeeded"],
        ],
      );
      assert.strictEqual(task.runs[0]?.runAgain?.from, "run-fix");
      assert.isTrue(task.needsYou);
      // A comment has GitHub's time if the harvest recorded one, and always its Attempt's end; a
      // Run's comments are newest first by the time they have.
      assert.deepStrictEqual(
        (task.comments ?? []).map(({ runId, kind, postedAt, attemptEndedAt }) => [
          runId,
          kind,
          postedAt,
          attemptEndedAt,
        ]),
        [
          ["run-review", "review-comment", null, "2026-10-04T09:12:00.000Z"],
          ["run-review", "review", "2026-10-04T09:05:00.000Z", "2026-10-04T09:12:00.000Z"],
          ["run-dev", "issue-comment", "2026-10-03T10:10:00.000Z", "2026-10-03T10:30:00.000Z"],
          ["run-plan", "issue-comment", null, "2026-10-02T09:20:00.000Z"],
        ],
      );
    }),
  );

  it.effect(
    "compares a merge of main from the checkout base rather than the first harvested parent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-attempt-range-" });
        const git = (...args: Array<string>) =>
          spawner
            .string(ChildProcess.make("git", args, { cwd: directory }))
            .pipe(Effect.map((text) => text.trim()));
        yield* git("init", "-b", "main");
        yield* git("config", "user.name", "Test");
        yield* git("config", "user.email", "test@example.com");
        yield* git("commit", "--allow-empty", "-m", "Common ancestor");
        yield* git("checkout", "-b", "feature");
        yield* fs.writeFileString(path.join(directory, "previous-round.txt"), "Previous PR work\n");
        yield* git("add", ".");
        yield* git("commit", "-m", "Previous round");
        const baseOutput = yield* git("rev-parse", "HEAD");
        const base = CommitSha.make(baseOutput);
        yield* git("checkout", "main");
        yield* fs.writeFileString(path.join(directory, "main-update.txt"), "Main update\n");
        yield* git("add", ".");
        yield* git("commit", "-m", "Main update");
        const mainOutput = yield* git("rev-parse", "HEAD");
        const main = CommitSha.make(mainOutput);
        yield* git("checkout", "feature");
        yield* git("merge", "--no-ff", "main", "-m", "Merge main");
        const headOutput = yield* git("rev-parse", "HEAD");
        const head = CommitSha.make(headOutput);
        const { facts } = yield* harvestFacts(
          {
            attemptId: AttemptId.make("run-plan/2"),
            repository,
            baseCommit: base,
            revision: RepositoryRevision.make("feature"),
            payload: {},
            preparedAt: Option.none(),
            botLogin: Option.none(),
            agent: developer,
            requiresCi: false,
          },
          (command, args) =>
            command === "git"
              ? args[0] === "ls-remote"
                ? Effect.succeed([`${head}\trefs/heads/feature`])
                : git(...args).pipe(Effect.map((text) => text.split("\n")))
              : Effect.succeed([
                  jsonKey([
                    [
                      {
                        number: 41,
                        html_url: pullUrl(41),
                        state: "open",
                        merged_at: null,
                        head: { sha: head, ref: "feature", repo: { id: 1, full_name: repository } },
                        base: { repo: { id: 1 } },
                      },
                    ],
                  ]),
                ]),
          Effect.succeed(emptyAttemptWindows),
        );
        assert.deepStrictEqual(
          facts.flatMap((fact) => (fact._tag === "Commit" ? [fact.sha] : [])).slice(0, 1),
          [main],
        );
        const snapshot = summary(
          "run-plan",
          40,
          "plan",
          RunState.Succeeded.make(),
          "2026-10-02T09:00:00Z",
          (runId) => [
            attempt(
              runId,
              2,
              "2026-10-02T09:00:00Z",
              succeeded,
              Option.some("2026-10-02T09:20:00Z"),
            ),
          ],
          Option.some(StepResult.make({ message: "Merged main", facts })),
        );
        const changes = harvestedAttemptChanges(snapshot);
        assert.strictEqual(changes[0]?.base, base);
        assert.strictEqual(changes[0]?.head, head);
        const files = yield* git("diff", "--name-only", `${base}...${head}`);
        assert.strictEqual(files, "main-update.txt");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves recorded attempt changes after CI settles as Failed and a retry", () =>
    Effect.sync(() => {
      const outcome = AttemptFailed.make({ failure: AgentFailure.make({ message: "CI failed" }) });
      const original = runs[0];
      assert(original !== undefined);
      assert(Option.isSome(original.step.result));
      const producerId = AttemptId.make("run-plan/2");
      const result = StepResult.make({
        ...original.step.result.value,
        attemptId: Option.some(producerId),
      });
      const waiting = RunSnapshot.make({
        ...original,
        run: Run.make({
          ...original.run,
          state: RunState.AwaitingCi.make({
            handoff: CiHandoff.make({
              pullRequest: GitHubItemNumber.make(41),
              head: CommitSha.make("a".repeat(40)),
              fixLoop: LoopName.make("fix-ci"),
              timeoutSeconds: 1800,
              onGreen: [],
              loopLabels: "recorded",
            }),
          }),
        }),
        step: Step.make({ ...original.step, result: Option.some(result) }),
        attempts: original.attempts.map((attempt) =>
          attempt.id === producerId
            ? Attempt.make({
                ...attempt,
                outcome: Option.some(AttemptAwaitingCi.make()),
                result: Option.some(result),
              })
            : attempt,
        ),
      });
      const expected = harvestedAttemptChanges(waiting);
      assert.strictEqual(expected[0]?.attemptId, producerId);
      const settled = RunSnapshot.make({
        ...waiting,
        run: Run.make({
          ...waiting.run,
          state: RunState.Failed.make(),
        }),
        attempts: waiting.attempts.map((attempt) =>
          attempt.id === producerId
            ? Attempt.make({ ...attempt, outcome: Option.some(outcome) })
            : attempt,
        ),
      });
      assert.deepStrictEqual(harvestedAttemptChanges(settled), expected);
      const retrying = RunSnapshot.make({
        ...settled,
        run: Run.make({ ...settled.run, state: RunState.Running.make() }),
        attempts: [
          ...settled.attempts,
          attempt(original.run.id, 3, "2026-10-02T10:00:00Z", Option.none(), Option.none()),
        ],
      });
      assert.deepStrictEqual(harvestedAttemptChanges(retrying), expected);
      const nextBase = CommitSha.make("a".repeat(40));
      const nextHead = CommitSha.make("b".repeat(40));
      const nextResult = StepResult.make({
        message: "Retry succeeded",
        facts: [
          PullRequest.make({
            number: 41,
            url: new URL(pullUrl(41)),
            base: Option.some(nextBase),
            head: Option.some(nextHead),
          }),
        ],
      });
      const completed = RunSnapshot.make({
        ...retrying,
        run: Run.make({ ...retrying.run, state: RunState.Succeeded.make() }),
        step: Step.make({ ...retrying.step, result: Option.some(nextResult) }),
        attempts: retrying.attempts.map((attempt) =>
          attempt.number === 3
            ? Attempt.make({ ...attempt, outcome: succeeded, result: Option.some(nextResult) })
            : attempt,
        ),
      });
      const changes = harvestedAttemptChanges(completed);
      assert.deepStrictEqual(changes.slice(0, 1), expected);
      assert.strictEqual(changes.length, 2);
      assert.strictEqual(changes[1]?.number, 3);
      assert.strictEqual(changes[1]?.base, nextBase);
      assert.strictEqual(changes[1]?.head, nextHead);
    }),
  );

  it.effect("does not return another repository's item on a shared board", () =>
    Effect.gen(function* () {
      const base = yield* instance;
      const other = RepositoryName.make("basaltbytes/other");
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 2,
        repos: [{ name: other }, { name: repository }],
        projects: [{ id: "shared", name: "Shared", repositories: [other, repository] }],
      });
      const shared = LoadedInstance.make({ ...base, config });
      const missing = yield* Effect.flip(readTask(40, other, [], shared));
      assert.strictEqual(missing._tag, "BoardItemNotFoundError");
      const { task } = yield* readTask(40, RepositoryName.make("BasaltBytes/Usine"), [], shared);
      assert.strictEqual(task.repository, repository);
    }),
  );

  it.effect("refuses an Item outside the Board and a repository that is not a Project", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(readTask(99));
      assert.strictEqual(missing._tag, "BoardItemNotFoundError");
      const elsewhere = yield* Effect.flip(readTask(40, RepositoryName.make("someone/else")));
      assert.strictEqual(elsewhere._tag, "BoardProjectNotFoundError");
    }),
  );
});
