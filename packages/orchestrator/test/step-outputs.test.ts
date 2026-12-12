import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { GitHubUserId, ProjectScope, RequestPermissions, RoleBinding } from "@usine/core/access";
import { AttemptId } from "@usine/core/attempt";
import { gitHubItemKey, GitHubItemNumber } from "@usine/github/item";
import { jsonKey } from "@usine/core/json-key";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { StepName } from "@usine/core/step";
import { StepOutput, StepOutputName } from "@usine/core/step/output";
import { PullRequest, StepResult } from "@usine/core/step/result";
import { StepOutputContext, StepOutputStore } from "@usine/engine/step-outputs";
import { memoryStepOutputLayer } from "@usine/engine/step-outputs/memory";
import { DateTime, Effect, flow, Layer, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { gunzipSync } from "node:zlib";
import { OperatorObservation, WalkthroughStampMismatchError } from "../src/operator/operator.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { succeededStepOutputs } from "./support/step-outputs.ts";
import {
  attempt,
  instance,
  observation,
  planWalkthrough,
  pullUrl,
  repository,
  reviewWalkthrough,
  runs,
  succeeded,
  summary,
  walkthrough,
} from "./support/task.ts";

/** The split Run's walkthrough, of the head of PR #42 that its Attempt pushed. */
const splitWalkthrough = walkthrough("a", "Split");

/** A second Run on issue #40, whose Attempt pushed PR #42 instead of PR #41. */
const splitRun = summary(
  "run-split",
  40,
  "split",
  RunState.Succeeded.make(),
  "2026-10-03T12:00:00.000Z",
  (runId) => [
    attempt(
      runId,
      1,
      "2026-10-03T12:00:00.000Z",
      succeeded,
      Option.some("2026-10-03T12:20:00.000Z"),
    ),
  ],
  Option.some(
    StepResult.make({
      message: "Split the fix.",
      facts: [
        PullRequest.make({
          number: 42,
          base: Option.some(CommitSha.make("c".repeat(40))),
          url: new URL(pullUrl(42)),
          head: Option.some(CommitSha.make("a".repeat(40))),
        }),
      ],
      outputs: [splitWalkthrough.ref],
    }),
  ),
);

const storeOutput = (runId: string, item: number, output: StepOutput) =>
  Effect.flatMap(StepOutputStore, (store) =>
    store.write(
      StepOutputContext.make({
        attemptId: AttemptId.make(`${runId}/${runId === "run-plan" ? 2 : 1}`),
        runId: RunId.make(runId),
        stepName: StepName.make("run"),
        repository,
        itemKey: gitHubItemKey(repository, item),
      }),
      [output],
    ),
  );

/** The fixture instance with the repository in Project `alpha`, and a second Project `beta`. */
const projectsInstance = Effect.gen(function* () {
  const fixtureInstance = yield* instance;
  const projectConfig = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }, { name: "acme/hidden" }],
    projects: [
      { id: "alpha", name: "Alpha", repositories: [repository] },
      { id: "beta", name: "Beta", repositories: ["acme/hidden"] },
    ],
  });
  return LoadedInstance.make({ ...fixtureInstance, config: projectConfig });
});

const viewerOf = (project: string) =>
  RoleBinding.make({
    name: `${project}-viewer`,
    member: GitHubUserId.make(1),
    role: "viewer",
    scope: ProjectScope.make({ project: ProjectId.make(project) }),
  }).permissions;

describe("Step outputs", () => {
  it.effect("lists a Task's outputs newest first, and marks those behind the head", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        // Stored in an order that neither the Run IDs nor the Items give.
        yield* storeOutput("run-review", 41, reviewWalkthrough);
        yield* TestClock.adjust("1 minute");
        yield* storeOutput("run-split", 40, splitWalkthrough);
        yield* TestClock.adjust("1 minute");
        yield* storeOutput("run-plan", 40, planWalkthrough);
        const task = yield* operator.task(repository, GitHubItemNumber.make(40));
        assert.deepStrictEqual(
          (task.outputs ?? []).map(({ runId, item, pullRequest, commit, stale }) => ({
            runId: String(runId),
            item: Number(item),
            pullRequest: Number(pullRequest),
            commit: String(commit),
            stale,
          })),
          [
            // The plan Run ran on issue #40, and its Attempt pushed PR #41, whose head moved on.
            { runId: "run-plan", item: 40, pullRequest: 41, commit: "b".repeat(40), stale: true },
            // The split Run ran on issue #40 too, and its Attempt pushed PR #42 at its head.
            {
              runId: "run-split",
              item: 40,
              pullRequest: 42,
              commit: "a".repeat(40),
              stale: false,
            },
            // The review Run ran on PR #41 at its head.
            {
              runId: "run-review",
              item: 41,
              pullRequest: 41,
              commit: "a".repeat(40),
              stale: false,
            },
          ],
        );
        assert.strictEqual(task.outputs?.[2]?.size, reviewWalkthrough.size);
        const read = yield* operator.taskSummary(repository, GitHubItemNumber.make(40));
        assert.notProperty(read, "outputs");

        // A larger output adds no bytes to the task, apart from the digits of its size.
        const size = 100_002;
        yield* storeOutput(
          "run-review",
          41,
          StepOutput.make({ ...reviewWalkthrough, content: "x".repeat(100_000), size }),
        );
        const grown = yield* operator.task(repository, GitHubItemNumber.make(40));
        assert.strictEqual(
          jsonKey(grown).length - jsonKey(task).length,
          String(size).length - String(reviewWalkthrough.size).length,
        );
      }).pipe(
        Effect.provide(
          observation(requested, [], undefined, succeededStepOutputs, [...runs, splitRun]).pipe(
            Layer.provide(fixedInstanceLayer(fixtureInstance)),
          ),
        ),
      );
    }),
  );

  it.effect("reads a Run's output body, and answers not found to a viewer of another Project", () =>
    Effect.gen(function* () {
      const loaded = yield* projectsInstance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        yield* storeOutput("run-review", 41, reviewWalkthrough);
        const name = reviewWalkthrough.name;
        const read = yield* operator
          .runOutput(RunId.make("run-review"), name)
          .pipe(Effect.provideService(RequestPermissions, viewerOf("alpha")));
        assert.strictEqual(read.output.sha256, reviewWalkthrough.sha256);
        assert.strictEqual(
          gunzipSync(read.gzip).toString("utf8"),
          jsonKey(reviewWalkthrough.content),
        );

        const refusals = yield* Effect.forEach(
          [
            // A viewer of another Project can't tell the Run exists.
            ["run-review", name, viewerOf("beta")],
            ["run-missing", name, viewerOf("alpha")],
            ["run-review", StepOutputName.make("other"), viewerOf("alpha")],
            // The plan Run's result names an output that was never stored.
            ["run-plan", name, viewerOf("alpha")],
          ] as const,
          ([runId, output, grants]) =>
            operator.runOutput(RunId.make(runId), output).pipe(
              Effect.provideService(RequestPermissions, grants),
              Effect.flip,
              Effect.map((error) => error._tag),
            ),
        );
        assert.deepStrictEqual(refusals, [
          "StepOutputNotFoundError",
          "StepOutputNotFoundError",
          "StepOutputNotFoundError",
          "StepOutputNotFoundError",
        ]);
      }).pipe(
        Effect.provide(
          observation(requested, [], undefined, succeededStepOutputs).pipe(
            Layer.provide(fixedInstanceLayer(loaded)),
          ),
        ),
      );
    }),
  );

  it.effect("lists a pruned output with its prune time, and answers its body read as pruned", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      // PR #41 closed at the test clock's start.
      const outputs = memoryStepOutputLayer(
        () => Effect.succeed(true),
        (item) =>
          Effect.succeed(
            item === gitHubItemKey(repository, 41)
              ? Option.some(DateTime.makeUnsafe(0))
              : Option.none(),
          ),
      );
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        yield* storeOutput("run-review", 41, reviewWalkthrough);
        yield* storeOutput("run-split", 40, splitWalkthrough);
        const runId = RunId.make("run-review");
        const name = reviewWalkthrough.name;
        const asAda = Effect.provideService(ActingMember, Option.some(OperatorLogin.make("ada")));
        const marks = {
          version: 1 as const,
          walkthrough: "walkthroughs/review.md",
          pr: 41,
          stamp: "a".repeat(40),
          sections: {},
          files: {},
        };
        yield* operator.saveWalkthroughReview(runId, name, marks).pipe(asAda);
        yield* TestClock.adjust("1 day");
        const pruned = yield* (yield* StepOutputStore).prune(DateTime.makeUnsafe(1));
        assert.strictEqual(pruned, 1);
        const save = yield* operator
          .saveWalkthroughReview(runId, name, marks)
          .pipe(asAda, Effect.flip);
        assert.strictEqual(save._tag, "StepOutputPrunedError");
        const saved = yield* operator.walkthroughReview(runId, name).pipe(asAda);
        assert.deepStrictEqual(saved, Option.some(marks));
        const task = yield* operator.task(repository, GitHubItemNumber.make(40));
        assert.deepStrictEqual(
          (task.outputs ?? []).map(({ runId, prunedAt }) => [String(runId), prunedAt]),
          [
            ["run-split", null],
            ["run-review", "1970-01-02T00:00:00.000Z"],
          ],
        );
        const read = yield* operator
          .runOutput(RunId.make("run-review"), reviewWalkthrough.name)
          .pipe(Effect.flip);
        assert(read._tag === "StepOutputPrunedError");
        assert.strictEqual(DateTime.formatIso(read.prunedAt), "1970-01-02T00:00:00.000Z");
        const kept = yield* operator.runOutput(RunId.make("run-split"), splitWalkthrough.name);
        assert.strictEqual(kept.output.sha256, splitWalkthrough.sha256);
      }).pipe(
        Effect.provide(
          observation(requested, [], undefined, outputs, [...runs, splitRun]).pipe(
            Layer.provide(fixedInstanceLayer(fixtureInstance)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "saves each member's walkthrough review marks apart, and refuses a stamp of another commit than the walkthrough's",
    () =>
      Effect.gen(function* () {
        const loaded = yield* projectsInstance;
        const requested = yield* Ref.make<ReadonlyArray<string>>([]);
        const runId = RunId.make("run-review");
        const name = reviewWalkthrough.name;
        const marks = (stamp: string, section: string) => ({
          version: 1 as const,
          walkthrough: "walkthroughs/review.md",
          pr: 41,
          stamp,
          sections: { [section]: { hash: `hash-${section}`, at: "2026-12-06T10:00:00.000Z" } },
          files: {},
        });
        const as = (member: string, project = "alpha") =>
          flow(
            Effect.provideService(ActingMember, Option.some(OperatorLogin.make(member))),
            Effect.provideService(RequestPermissions, viewerOf(project)),
          );
        yield* Effect.gen(function* () {
          const operator = yield* OperatorObservation;
          yield* storeOutput("run-review", 41, reviewWalkthrough);
          const adas = marks("a".repeat(40), "intro");
          yield* operator.saveWalkthroughReview(runId, name, adas).pipe(as("ada"));
          const graces = marks("a".repeat(40), "design");
          const before = yield* operator.walkthroughReview(runId, name).pipe(as("grace"));
          yield* operator.saveWalkthroughReview(runId, name, graces).pipe(as("grace"));
          const reads = yield* Effect.forEach(["ada", "grace"], (member) =>
            operator.walkthroughReview(runId, name).pipe(as(member)),
          );
          // Grace read none of Ada's marks, and her save left Ada's alone.
          assert.deepStrictEqual(before, Option.none());
          assert.deepStrictEqual(reads, [Option.some(adas), Option.some(graces)]);

          const refusals = yield* Effect.forEach(
            [
              operator
                .saveWalkthroughReview(runId, name, marks("b".repeat(40), "intro"))
                .pipe(as("ada")),
              // A viewer of another Project can't tell the Run exists.
              operator.walkthroughReview(runId, name).pipe(as("ada", "beta")),
              operator.saveWalkthroughReview(runId, name, adas).pipe(as("ada", "beta")),
              // A credential without a member has no marks to read.
              operator
                .walkthroughReview(runId, name)
                .pipe(Effect.provideService(RequestPermissions, viewerOf("alpha"))),
            ],
            (refused) =>
              refused.pipe(
                Effect.flip,
                Effect.map((error) => error._tag),
              ),
          );
          assert.deepStrictEqual(refusals, [
            "WalkthroughStampMismatchError",
            "StepOutputNotFoundError",
            "StepOutputNotFoundError",
            "AccessDenied",
          ]);
          const kept = yield* operator.walkthroughReview(runId, name).pipe(as("ada"));
          assert.deepStrictEqual(kept, Option.some(adas));

          // Compiled again at the output's commit, the walkthrough keeps the commit that its
          // source was written at, and the viewer stamps the marks with that one.
          yield* storeOutput("run-review", 41, walkthrough("a", "Review", "f"));
          const recompiled = marks("f".repeat(40), "intro");
          yield* operator.saveWalkthroughReview(runId, name, recompiled).pipe(as("ada"));
          const ofOutput = yield* operator
            .saveWalkthroughReview(runId, name, adas)
            .pipe(as("ada"), Effect.flip);
          assert.instanceOf(ofOutput, WalkthroughStampMismatchError);
          assert.deepStrictEqual(
            [ofOutput.stamp, ofOutput.commit],
            ["a".repeat(40), Option.some("f".repeat(40))],
          );

          // Content that names no commit takes no marks, and the stored ones stay.
          yield* storeOutput(
            "run-review",
            41,
            StepOutput.make({ ...reviewWalkthrough, content: { format: 1, title: "Review" } }),
          );
          const unpinned = yield* operator
            .saveWalkthroughReview(runId, name, recompiled)
            .pipe(as("ada"), Effect.flip);
          assert.instanceOf(unpinned, WalkthroughStampMismatchError);
          assert.deepStrictEqual(
            [unpinned.stamp, unpinned.commit],
            ["f".repeat(40), Option.none()],
          );
          const unchanged = yield* operator.walkthroughReview(runId, name).pipe(as("ada"));
          assert.deepStrictEqual(unchanged, Option.some(recompiled));
        }).pipe(
          Effect.provide(
            observation(requested, [], undefined, succeededStepOutputs).pipe(
              Layer.provide(fixedInstanceLayer(loaded)),
            ),
          ),
        );
      }),
  );
});
