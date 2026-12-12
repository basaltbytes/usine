import type { CheckRunName, CheckRunState } from "@usine/core/check-run";
import { ChangeBus } from "@usine/core/changes";
import { gitHubItemKey, GitHubItemKey, type GitHubItemNumber } from "@usine/github/item";
import type { LoopName } from "@usine/core/loop";
import { qualifyingProject, repositoryProjectSlug } from "@usine/core/project";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import type { RunState } from "@usine/core/run/state";
import { RunCheckRun, RunCheckRuns, type RunCheckTarget } from "@usine/engine/run-checks";
import { StepOutputStore } from "@usine/engine/step-outputs";
import { CheckRunReport, GitHubCheckWriter } from "@usine/github/check-writer";
import { GitHubIdentity } from "@usine/github/identity";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Queue,
  Schedule,
  Schema,
  Stream,
} from "effect";

/**
 * The origin of the instance's web UI, which a check run's Details link opens. `None` posts check
 * runs without a link.
 */
export const InstanceOrigin = Context.Reference<Option.Option<URL>>(
  "@usine/orchestrator/run-checks/InstanceOrigin",
  { defaultValue: () => Option.none() },
);

/** How often usine compares every unsettled check run with the state of its Run. */
const SWEEP_INTERVAL = Duration.minutes(5);

const decodeItemKey = Schema.decodeOption(GitHubItemKey);

/**
 * Returns the check run state for a Run in `state`, or `None` before its first Attempt starts.
 * A closed Run that didn't cancel succeeds when `hasOutput` finds an output of its Loop for its
 * head.
 */
const desiredState = <E>(
  state: RunState,
  hasOutput: Effect.Effect<boolean, E>,
): Effect.Effect<Option.Option<CheckRunState>, E> =>
  Match.valueTags(state, {
    Pending: () => Effect.succeedNone,
    Waiting: () => Effect.succeedNone,
    Queued: () => Effect.succeedNone,
    Running: () => Effect.succeedSome("in_progress" as const),
    AwaitingCi: () => Effect.succeedSome("in_progress" as const),
    Canceled: () => Effect.succeedSome("cancelled" as const),
    Succeeded: () => closedState(hasOutput),
    HandedOff: () => closedState(hasOutput),
    Failed: () => closedState(hasOutput),
  });

const closedState = <E>(hasOutput: Effect.Effect<boolean, E>) =>
  Effect.map(hasOutput, (found): Option.Option<CheckRunState> =>
    Option.some(found ? "success" : "failure"),
  );

/** Returns the title and summary that a check run in `state` shows for a Run of `loop`. */
const reportText = (state: CheckRunState, loop: LoopName) => {
  switch (state) {
    case "in_progress":
      return { title: "Running", summary: `usine is running loop ${loop} on this commit.` };
    case "success":
      return {
        title: "Output stored",
        summary: `usine stored an output of loop ${loop} for this commit.`,
      };
    case "failure":
      return {
        title: "No output",
        summary: `The run of loop ${loop} ended without an output for this commit. Its task page in usine shows why.`,
      };
    case "cancelled":
      return { title: "Canceled", summary: `The run of loop ${loop} was canceled.` };
  }
};

/**
 * Returns the Details link of a Run's check run: the task page of its pull request, on the
 * walkthrough tab, at `origin`. The project is the one that qualifies the Loop name, or else the
 * one derived from the repository.
 */
export const taskPageUrl = (
  origin: URL,
  loop: LoopName,
  repository: RepositoryName,
  item: GitHubItemNumber,
): URL => {
  const project = Option.getOrElse(qualifyingProject(loop), () =>
    repositoryProjectSlug(repository),
  );
  const url = new URL(`/projects/${encodeURIComponent(project)}/tasks/${item}`, origin);
  url.searchParams.set("repository", repository);
  url.searchParams.set("tab", "walkthrough");
  return url;
};

/**
 * Posts and updates the GitHub check run of each Run whose Loop names one (`check`), on the head
 * of the pull request in the Run's trigger payload: `in_progress` once an Attempt starts, then
 * `success` when the head has a stored output of the Loop, from this Run or an earlier one,
 * `failure` when the Run closes without one, and `cancelled` when it's canceled. Each Run has one
 * check run, which later states update.
 */
export class RunChecks extends Context.Service<
  RunChecks,
  {
    /**
     * Brings the check run of the Run `runId` to the Run's state. Does nothing for a Run without a
     * check run name. Logs a check run that GitHub refuses, and a withheld `checks: write`; the
     * next sweep tries again.
     */
    readonly reconcile: (runId: RunId) => Effect.Effect<void>;
    /** Reconciles every Run that is open or whose check run usine last posted as in progress. */
    readonly sweep: Effect.Effect<void>;
  }
>()("@usine/orchestrator/run-checks/RunChecks") {
  /**
   * Provides the reconciler and runs it in the layer's scope: for each changed Run, and in a sweep
   * every five minutes, so a missed change or a refused request is retried.
   */
  static readonly layer: Layer.Layer<
    RunChecks,
    never,
    GitHubIdentity | GitHubCheckWriter | RunCheckRuns | StepOutputStore
  > = Layer.effect(
    RunChecks,
    Effect.gen(function* () {
      const records = yield* RunCheckRuns;
      const outputs = yield* StepOutputStore;
      const identity = yield* GitHubIdentity;
      const writer = yield* GitHubCheckWriter;
      const origin = yield* InstanceOrigin;

      /** Returns whether a succeeded Attempt of a Run of `loop` stored an output for `head`. */
      const hasOutput = Effect.fn("RunChecks.hasOutput")(function* (
        loop: LoopName,
        repository: RepositoryName,
        item: GitHubItemNumber,
        head: CommitSha,
      ) {
        const stored = yield* outputs.list(gitHubItemKey(repository, item), Option.none());
        const runs = new Set(
          stored.filter(({ commit }) => Option.contains(commit, head)).map(({ runId }) => runId),
        );
        for (const runId of runs) {
          const run = yield* records.target(runId);
          if (Option.exists(run, (found) => found.loop === loop)) return true;
        }
        return false;
      });

      const post = Effect.fn("RunChecks.post")(function* (
        target: RunCheckTarget,
        check: CheckRunName,
        head: CommitSha,
        item: GitHubItemNumber,
        state: CheckRunState,
        posted: Option.Option<RunCheckRun>,
      ) {
        const report = CheckRunReport.make({
          state,
          ...reportText(state, target.loop),
          detailsUrl: Option.map(origin, (url) =>
            taskPageUrl(url, target.loop, target.repository, item),
          ),
        });
        const checkRunId = yield* Option.match(posted, {
          onNone: () => writer.create(target.repository, head, check, report),
          onSome: ({ checkRunId }) =>
            writer.update(target.repository, checkRunId, report).pipe(Effect.as(checkRunId)),
        });
        yield* records.save(
          RunCheckRun.make({
            runId: target.runId,
            repository: target.repository,
            head,
            name: check,
            checkRunId,
            state,
            postedAt: yield* DateTime.now,
          }),
        );
      });

      // The Runs whose in-progress check run was skipped and logged as withheld, so that later
      // changes and sweeps of a running Run don't log the same skip again.
      const withheldInProgress = new Set<RunId>();
      const reconcileRun = Effect.fn("RunChecks.reconcile")(function* (runId: RunId) {
        yield* Effect.annotateCurrentSpan({ runId });
        const found = yield* records.target(runId);
        if (Option.isNone(found) || Option.isNone(found.value.check)) return;
        const target = found.value;
        const check = found.value.check.value;
        const fields = {
          runId,
          loop: target.loop,
          repository: target.repository,
          itemKey: target.itemKey,
          check,
          state: target.state._tag,
        };
        const item = decodeItemKey(target.itemKey);
        if (Option.isNone(target.head) || Option.isNone(item)) {
          yield* Effect.logInfo(
            "Posted no check run: the Run's trigger payload has no pull request head",
            fields,
          );
          return;
        }
        const head = target.head.value;
        const [, , number] = item.value;
        const posted = yield* records.get(runId);
        const desired = yield* desiredState(
          target.state,
          hasOutput(target.loop, target.repository, number, head),
        );
        if (Option.isNone(desired)) {
          yield* Effect.logInfo("Posted no check run: no Attempt of the Run started", fields);
          return;
        }
        const state = desired.value;
        const loggedWithheld = withheldInProgress.has(runId);
        if (state !== "in_progress") withheldInProgress.delete(runId);
        if (Option.exists(posted, (record) => record.state === state)) return;
        if (Option.isNone(posted) && state === "cancelled") {
          yield* Effect.logInfo(
            "Posted no check run: the Run was canceled before usine posted one",
            fields,
          );
          return;
        }
        const access = yield* identity.checkRuns;
        if (access.post !== "granted") {
          if (!(loggedWithheld && state === "in_progress"))
            yield* Effect.logInfo(
              access.post === "withheld"
                ? "Posted no check run: the GitHub App installation withholds checks: write"
                : "Posted no check run: GitHub lets only GitHub Apps post check runs, and usine acts on GitHub as a personal account",
              { ...fields, desired: state },
            );
          if (state === "in_progress") withheldInProgress.add(runId);
          return;
        }
        yield* post(target, check, head, number, state, posted);
        yield* Effect.logInfo("Posted the Run's check run state", {
          ...fields,
          head,
          posted: state,
          previous: Option.match(posted, {
            onNone: () => "none",
            onSome: (record) => record.state,
          }),
        });
      });
      const reconcile = (runId: RunId) =>
        reconcileRun(runId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not post the Run's check run; the next sweep tries again", {
              runId,
              errorTag: error._tag,
              message: error.message,
            }),
          ),
        );

      const queue = yield* Queue.unbounded<RunId>();
      const sweep = Effect.gen(function* () {
        const runs = yield* records.unsettled.pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not list the Runs with an unsettled check run", {
              errorTag: error._tag,
            }).pipe(Effect.as<ReadonlyArray<RunId>>([])),
          ),
        );
        if (runs.length > 0)
          yield* Effect.logDebug("Sweeping the Runs with an unsettled check run", {
            runs: runs.length,
          });
        yield* Queue.offerAll(queue, runs);
      }).pipe(Effect.withSpan("RunChecks.sweep"));

      // One fiber posts every check run, so two changes of a Run never create two check runs.
      yield* Queue.take(queue).pipe(Effect.flatMap(reconcile), Effect.forever, Effect.forkScoped);
      // Subscribes before the layer is built, so that no change published after it is missed.
      const { live } = yield* (yield* ChangeBus).open;
      yield* Stream.runForEach(live, ({ changes }) =>
        Queue.offerAll(
          queue,
          changes.flatMap(({ target }) => (target.kind === "run" ? [RunId.make(target.id)] : [])),
        ),
      ).pipe(Effect.forkScoped);
      yield* sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.forkScoped);
      return RunChecks.of({ reconcile, sweep });
    }),
  );
}
