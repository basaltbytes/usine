// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { RunEngine } from "@usine/engine/engine";
import { Context, Effect, FileSystem, Layer, Option, Path, Result } from "effect";
import { sqliteTempDirectory } from "../../../../../tooling/test/sqlite.mts";
import {
  committedBeforeCrash,
  engineLayer,
  slottedExecutor,
  submission,
  waitFor,
} from "../../../../../packages/engine/test/support.ts";
import { hasUpgradeTools, run, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper restore (requires GNU tools and flock)", () => {
  it(
    "rolls back to the state that the attempts had when the previous server stopped",
    slowCli,
    () => {
      const result = run("open-attempts");
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("rolled-back");
      expect(result.attempts).toEqual([
        { run: 1, state: "finished" },
        { run: 2, state: "running" },
      ]);
      expect(result.transcript).toEqual([
        { run: 1, entry: "started" },
        { run: 2, entry: "started" },
        { run: 1, entry: "last words" },
        { run: 2, entry: "command started" },
      ]);
      expect(result.resumed).toEqual(["2"]);
    },
  );

  it.live(
    "restores a journal from which the previous engine runs only the unfinished attempt",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
        });
        const directory = InstanceDirectory.make(folder);
        const worker = WorkerName.make("local");
        const finished = RunId.make("finished");
        const open = RunId.make("open");
        yield* committedBeforeCrash(directory, (store) =>
          Effect.gen(function* () {
            yield* store.recordAndClaim(submission({ number: 1, item: "finished" }), finished);
            const started = yield* store.beginAttempt(finished, worker, "local", Option.none());
            assert(started._tag === "AttemptStarted");
            yield* store.finishAttempt(
              started.execution.attempt,
              Result.succeed(StepResult.make({ message: "before the upgrade", facts: [] })),
              "UnlessUnmatched",
              {
                picked: Option.none(),
                greenLabels: {
                  inherited: [],
                  inheritedMissing: Option.none(),
                  loop: Option.none(),
                },
              },
            );
            yield* store.recordAndClaim(submission({ number: 2, item: "open" }), open);
            yield* store.beginAttempt(open, worker, "local", Option.none());
          }),
        );
        const journal = path.join(directory, ".usine", "runtime.sqlite");
        const result = run("engine-journal", "normal", "systemd", Option.some(journal));
        expect(result.record.status, result.output).toBe("rolled-back");

        const { executor } = yield* slottedExecutor([
          Effect.succeed(StepResult.make({ message: "after the rollback", facts: [] })),
        ]);
        const services = yield* Layer.build(engineLayer(directory, executor));
        const engine = Context.get(services, RunEngine);
        const resumed = yield* waitFor(
          engine,
          open,
          ({ run: { state } }) => state._tag === "Succeeded",
        );
        expect(resumed.attempts).toHaveLength(2);
        const untouched = yield* engine.inspect(finished);
        expect(untouched.run.state._tag).toBe("Succeeded");
        expect(untouched.attempts).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    slowCli,
  );

  it.each(["migrated-api", "migrated-external"] as const)(
    "restores the previous runtime store and leaves durable.sqlite unchanged after %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.migrated).toBe(true);
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("rolled-back");
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
      expect(result.durable).toEqual([{ value: "before" }]);
      expect(result.snapshot).toEqual({
        mode: 0o600,
        configuration: [{ kind: "settings", value: "before" }],
      });
    },
  );

  it.each(["missing-backup"] as const)(
    "leaves the service stopped with a database recovery error after %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toContain("restore the databases");
      expect(result.running).toBe("");
    },
  );

  it.each([
    { scenario: "unsaved-rollback", recorded: true },
    { scenario: "unsaved-unrecorded-rollback", recorded: false },
  ] as const)(
    "starts nothing when it can't save which backup to restore: $scenario",
    slowCli,
    ({ scenario, recorded }) => {
      const result = run(scenario);
      const steps = `Rollback failed: could not save which backup to restore. No version was started. Stop usine.service if it still runs, reinstall version 1.0.0, restore the backup in ${result.current}, and start usine.service.`;
      expect(result.failed).toBe(true);
      expect(result.migrated).toBe(true);
      expect(result.previousStarts).toEqual([]);
      expect(result.running, result.stopPost.output).toBe("");
      expect(result.stopPost.commands).toBe("");
      expect(result.commands).not.toContain("@usine/server@1.0.0");
      expect(result.output, "the service output has the steps").toContain(steps);
      if (recorded) {
        assert(result.record.status === "failed");
        expect(result.record.reason).toBe(steps);
      } else {
        expect(result.record.status).toBe("installing");
      }
      expect(result.unaccepted).toBe("2.0.0");
    },
  );

  it("finishes a rollback on a disk that filled up after the installation", slowCli, () => {
    const result = run("full-disk-rollback");
    expect(result.migrated).toBe(true);
    expect(result.record.status, result.output).toBe("installing");
    expect(result.output).toContain("status=rolled-back action=not-saved");
    expect(result.previousStarts).toEqual(["settings"]);
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
  });
});
