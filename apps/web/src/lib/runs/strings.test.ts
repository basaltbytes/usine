import { AttemptNumber, ProviderRetry } from "@usine/core/attempt";
import { SalvagePushed, SalvageRef } from "@usine/core/attempt/salvage";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { FailedAttemptView, InfraFailureView, UnconfirmedStopView } from "@usine/api/run";
import { coreMessage } from "@usine/api/messages";
import { MachineQuotaWait } from "@usine/api/workers";
import { DateTime } from "effect";
import { assert, describe, it } from "vitest";
import { conflictingSalvageMessage, runStateLine } from "~/lib/runs/strings";
import { shortDurationLabel } from "~/lib/strings";
import { runState } from "~/lib/testing/run-state";

it("rounds a short duration down, so that a minute shows once it has passed", () => {
  for (const [seconds, label] of [
    [40.9, "40s"],
    [59 * 60 + 59, "59m"],
    [64 * 60 + 30, "1h 4m"],
    [26 * 3600, "26h 0m"],
  ] as const)
    assert.strictEqual(shortDurationLabel(seconds * 1000), label);
});

describe("salvage copy in the reader", () => {
  it("names the conflicting salvage a retry starts without", () => {
    const message = conflictingSalvageMessage(
      SalvagePushed.make({
        ref: SalvageRef.make("usine/salvage/run/2"),
        commit: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
      }),
    );
    assert.include(message, "usine/salvage/run/2 at 0123456");
    assert.include(message, "Not applied");
    assert.include(message, "conflicts with the current revision");
  });
});

describe("run state while a parent task isn't confirmed stopped", () => {
  const stop = (runId: string) =>
    UnconfirmedStopView.make({
      runId: RunId.make(runId),
      attemptNumber: AttemptNumber.make(1),
      worker: WorkerName.make("local"),
    });
  const run = {
    id: RunId.make("retrying"),
    state: runState("Running"),
    attempts: [],
    upgradeWait: null,
    loopPaused: false,
    providerRetry: null,
    machineWait: null,
    reconnecting: null,
  } as const;

  it("names the run's own attempt and the worker it still ends on", () => {
    assert.strictEqual(
      runStateLine(run, stop("retrying")),
      "Waiting for attempt 1 to stop on local",
    );
  });

  it("names an earlier run's attempt", () => {
    assert.strictEqual(
      runStateLine(run, stop("canceled")),
      "Waiting for attempt 1 of an earlier run to stop on local",
    );
  });
});

it("shows the provider refusal and the scheduled attempt in the run header", () => {
  const message = "Selected model is at capacity. Please try a different model.";
  const line = runStateLine({
    id: RunId.make("capacity"),
    state: runState("Running"),
    attempts: [],
    upgradeWait: null,
    loopPaused: false,
    machineWait: null,
    reconnecting: null,
    providerRetry: ProviderRetry.make({
      message,
      nextAttempt: AttemptNumber.make(2),
      retryAt: DateTime.makeUnsafe(new Date(2026, 9, 29, 2, 4)),
    }),
  });
  assert.include(line, message);
  assert.include(line, "attempt 2 at 2026-10-29 02:04");
});

it("shows that another run's attempt tests the provider in place of a past next try", () => {
  const line = runStateLine({
    id: RunId.make("capacity"),
    state: runState("Pending"),
    attempts: [],
    upgradeWait: null,
    loopPaused: false,
    machineWait: null,
    reconnecting: null,
    providerRetry: ProviderRetry.make({
      message: "You've hit your limit",
      nextAttempt: AttemptNumber.make(1),
      retryAt: DateTime.makeUnsafe(new Date(2026, 9, 29, 2, 4)),
      testedByAnotherRun: true,
    }),
  });
  assert.strictEqual(
    line,
    "Provider at capacity: You've hit your limit Next try: attempt 1 after another run's attempt tests the provider.",
  );
});

it("shows the assigned worker quota refusal while a persisted attempt waits for its machine", () => {
  const line = runStateLine({
    id: RunId.make("quota"),
    state: runState("Running"),
    attempts: [],
    upgradeWait: null,
    loopPaused: false,
    providerRetry: null,
    machineWait: MachineQuotaWait.make({
      worker: WorkerName.make("hetzner-pool"),
      message: "shared core limit exceeded",
    }),
    reconnecting: null,
  });
  assert.strictEqual(line, "Waiting for hetzner-pool: shared core limit exceeded");
});

it("shows the server's sentence while a running attempt reconnects after a restart", () => {
  const line = runStateLine({
    id: RunId.make("reconnecting"),
    state: runState("Running"),
    attempts: [],
    upgradeWait: null,
    loopPaused: false,
    providerRetry: null,
    machineWait: null,
    reconnecting: coreMessage("run.reconnecting", {
      worker: "build_1",
      error: "GitHub answered with status 502.",
    }),
  });
  assert.strictEqual(
    line,
    "Reconnecting to the attempt on build_1 after a server restart. Last error: GitHub answered with status 502.",
  );
});

describe("run state while its loop is paused", () => {
  const held = {
    id: RunId.make("held"),
    state: runState("Queued"),
    attempts: [],
    upgradeWait: null,
    loopPaused: true,
    providerRetry: null,
    machineWait: null,
    reconnecting: null,
  } as const;

  it("says that the paused loop holds a queued run", () => {
    assert.strictEqual(runStateLine(held), "Held while the loop is paused");
  });

  it("says that the paused loop holds a run waiting to retry its failed attempt", () => {
    assert.strictEqual(
      runStateLine({
        ...held,
        state: runState("Running"),
        attempts: [
          {
            number: AttemptNumber.make(1),
            outcome: FailedAttemptView.make({
              failure: InfraFailureView.make({ message: "Lost the parent task" }),
            }),
          },
        ],
      }),
      "Held while the loop is paused",
    );
  });

  it("keeps the attempt line of a run whose attempt still runs", () => {
    assert.strictEqual(
      runStateLine({
        ...held,
        state: runState("Running"),
        attempts: [{ number: AttemptNumber.make(1), outcome: null }],
      }),
      "Running, attempt 1",
    );
  });
});
