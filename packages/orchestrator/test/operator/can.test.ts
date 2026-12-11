import { assert, describe, it } from "@effect/vitest";
import { WorkerName } from "@usine/core/worker";
import { Option } from "effect";
import { workerStateCan } from "../../src/operator/can.ts";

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
    });
    assert.strictEqual(preflight(false, Option.some(1)), "usine.worker_attempts_running");
  });

  it("allows preflight on an idle worker of a running scheduler", () => {
    assert.strictEqual(preflight(false, Option.some(0)), "allowed");
  });
});
