import { assert, describe, it } from "@effect/vitest";
import { mergeRefusalReason, reasonData } from "@usine/api/messages";
import { AgentFailureView } from "@usine/api/run";
import { InstanceScope, PermissionGrant, ProjectScope } from "@usine/core/access";
import { refused } from "@usine/core/can";
import { LoopName } from "@usine/core/loop";
import {
  AttemptRunning,
  BranchPattern,
  ChecksFailed,
  ChecksMissing,
  ChecksPending,
  DraftPullRequest,
  HeadMoved,
  MergeabilityUnknown,
  MergeConflict,
  MergeMethodNotAllowed,
  MethodChanged,
  NoMethod,
  PullRequestNotOpen,
  ReleasePullRequest,
} from "@usine/core/merge";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { WorkerName } from "@usine/core/worker";
import { Option, Record } from "effect";
import {
  accessDenied,
  converseEntry,
  loopStateCan,
  operationNotGranted,
  runStateCan,
  workerStateCan,
} from "../../src/operator/can.ts";
import { partitionNeeds } from "../../src/operator/attention.ts";
import { dismissalCan, RunFailureFact } from "../../src/operator/needs/fact.ts";
import { assertCatalogReason, permissionRequestFact } from "../support/can.ts";

const name = WorkerName.make("local");

/** Returns the code that refuses preflight on a Worker in this state, or `allowed`. */
const preflight = (preflightRunning: boolean, leased: Option.Option<number>) => {
  const entry = workerStateCan({ name, preflightRunning, leased }).runPreflight;
  return entry.allowed ? "allowed" : entry.reason.code;
};

describe("workerStateCan", () => {
  it("refuses preflight while one runs, before slots and attempts", () => {
    assert.strictEqual(preflight(true, Option.some(2)), "usine.worker_preflight_running");
    assert.strictEqual(preflight(true, Option.none()), "usine.worker_preflight_running");
  });

  it("refuses preflight while the scheduler runs no attempts, as in setup mode", () => {
    assert.strictEqual(preflight(false, Option.none()), "usine.worker_preflight_unavailable");
  });

  it("refuses preflight while an attempt runs on the worker, and names how many", () => {
    const entry = workerStateCan({ name, preflightRunning: false, leased: Option.some(1) });
    assert.deepStrictEqual(entry.runPreflight.allowed ? {} : entry.runPreflight.reason.data, {
      worker: "local",
      running: 1,
      action: "preflight",
    });
    assert.strictEqual(preflight(false, Option.some(1)), "usine.worker_attempts_running");
  });

  it("allows preflight on an idle worker of a running scheduler", () => {
    assert.strictEqual(preflight(false, Option.some(0)), "allowed");
  });
});

describe("the reasons of refused entries", () => {
  const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
  const runFacts = (state: RunState.RunState, unresolved = true) =>
    Object.values(runStateCan({ state, unresolved, waitingForCapacity: false }));
  const failure = RunFailureFact.make({
    id: "run-failure",
    repository: RepositoryName.make("acme/alpha"),
    runId: RunId.make("run-1"),
    loop: LoopName.make("alpha/review"),
    failure: AgentFailureView.make({ message: "The agent stopped." }),
  });
  const entries = [
    ...partitionNeeds([failure, permissionRequestFact], [], []).needsYou.flatMap((need) =>
      Object.values(need.can),
    ),
    refused(accessDenied("operate", alpha, "operator.cancel")),
    refused(accessDenied("admin", InstanceScope.make(), "operator.replaceConfigurationEntity")),
    refused(operationNotGranted("operator.approve", "operate")),
    converseEntry({ grants: [], admits: () => true }, alpha, true),
    converseEntry(
      {
        grants: [PermissionGrant.make({ permission: "operate", scope: alpha })],
        admits: () => true,
      },
      alpha,
      false,
    ),
    ...runFacts(RunState.Running.make()),
    ...runFacts(RunState.Succeeded.make()),
    ...runFacts(RunState.Canceled.make({ reason: RunState.OperatorCanceled.make() })),
    ...runFacts(RunState.Failed.make()),
    ...runFacts(RunState.Failed.make(), false),
    ...Object.values(
      workerStateCan({
        name: WorkerName.make("local"),
        preflightRunning: true,
        leased: Option.none(),
      }),
    ),
    ...Object.values(
      workerStateCan({
        name: WorkerName.make("local"),
        preflightRunning: false,
        leased: Option.none(),
      }),
    ),
    ...Object.values(
      workerStateCan({
        name: WorkerName.make("local"),
        preflightRunning: false,
        leased: Option.some(2),
      }),
    ),
    ...Object.values(loopStateCan({ name: LoopName.make("alpha/review"), paused: true })),
    ...Object.values(loopStateCan({ name: LoopName.make("alpha/review"), paused: false })),
    ...Object.values(dismissalCan(true)),
    ...Object.values(dismissalCan(false)),
    ...[
      HeadMoved.make({
        expected: CommitSha.make("a".repeat(40)),
        actual: CommitSha.make("b".repeat(40)),
      }),
      PullRequestNotOpen.make({ state: "merged" }),
      DraftPullRequest.make(),
      ReleasePullRequest.make({ branch: "release/1.0", pattern: BranchPattern.make("release/*") }),
      MergeConflict.make(),
      MergeabilityUnknown.make(),
      ChecksMissing.make(),
      ChecksPending.make(),
      ChecksFailed.make(),
      AttemptRunning.make({ runId: RunId.make("run-1"), state: "Running" }),
      MergeMethodNotAllowed.make({ method: "rebase" }),
      NoMethod.make(),
      MethodChanged.make({ expected: "squash", actual: "rebase" }),
    ].map((refusal) => refused(mergeRefusalReason(refusal))),
  ];

  it("take their code, data, and sentence from the core's catalog", () => {
    for (const entry of entries) assertCatalogReason(entry);
  });

  it("give each reason code of the catalog, beside those that only the server gives", () => {
    const given = new Set(entries.map(assertCatalogReason));
    // The server's session can gives `auth.browser_session_required`; its test checks it.
    const expected = Record.keys(reasonData).filter(
      (code) => code !== "auth.browser_session_required",
    );
    for (const code of expected) assert.isTrue(given.has(code), `a refused entry gives ${code}`);
    assert.isTrue(given.has("access.denied"));
  });
});
