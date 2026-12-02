import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { Effect, Schema } from "effect";
import { supervisorPlacement } from "../src/supervisor-placement.ts";

const local = { name: "local", kind: "local" };
const remote = (name: string) => ({
  name,
  kind: "ssh",
  destination: name,
  root: "/srv/usine",
  max_concurrent_attempts: 1,
});

/** The placement of the supervisor of an instance whose `usine.yaml` lists `workers`. */
const placementOf = (workers: ReadonlyArray<unknown>) =>
  Effect.map(
    Schema.decodeUnknownEffect(UsineConfig)({ version: 1, repos: [], settings: {}, workers }),
    (config) => supervisorPlacement(config.workers),
  );

describe("the supervisor's placement", () => {
  it.effect("is the host of the local worker, whatever other workers the instance has", () =>
    Effect.gen(function* () {
      const onlyLocal = yield* placementOf([local]);
      assert.strictEqual(onlyLocal.kind, "host");
      assert(onlyLocal.kind === "host");
      assert.strictEqual(onlyLocal.worker, "local");
      const both = yield* placementOf([remote("build-1"), local, remote("build-2")]);
      assert(both.kind === "host");
      assert.strictEqual(both.worker, "local");
      assert.include(both.reason, "worker local is local");
    }),
  );

  it.effect("is the supervisor sandbox's container without a local worker", () =>
    Effect.gen(function* () {
      const onlySsh = yield* placementOf([remote("build-1"), remote("build-2")]);
      assert.strictEqual(onlySsh.kind, "container");
      assert.include(onlySsh.reason, "no worker is local");
      // `usine.yaml` lists at least one worker, so only the function sees none.
      assert.strictEqual(supervisorPlacement([]).kind, "container");
    }),
  );
});
