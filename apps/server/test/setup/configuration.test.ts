import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import {
  ConfigurationStore,
  configurationDiff,
  configurationEntities,
} from "@usine/config/configuration";
import { InstancePath } from "@usine/config/file";
import { ConfigurationFolder } from "@usine/config/folder-codec";
import { LoadedInstance } from "@usine/config/instance";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Effect, FileSystem, Layer, Logger, Option, Schema } from "effect";
import { assert, it } from "vitest";
import { initializeConfiguration } from "../../src/configuration/runtime.ts";

const parser = ConfigParser.layer.pipe(Layer.provide(MarcbachmannCelLayer));
const StepLog = Schema.Struct({ step: Schema.String, outcome: Schema.String });

/** A logger that appends the `step` and `outcome` of each `Configuration step finished` line. */
const stepLogger = (steps: Array<string>) =>
  Logger.make<unknown, void>(({ message }) => {
    if (!Array.isArray(message) || message[0] !== "Configuration step finished") return;
    for (const { step, outcome } of Option.toArray(Schema.decodeUnknownOption(StepLog)(message[1])))
      steps.push(`${step} ${outcome}`);
  });

const services = Layer.mergeAll(memoryConfigurationLayer, ConfigurationFolder.layer).pipe(
  Layer.provideMerge(parser),
  Layer.provideMerge(NodeServices.layer),
);
it("starts an empty instance with one database revision and resumes without creating bootstrap files", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-empty-setup-" });
      const root = InstanceDirectory.make(directory);
      const steps: Array<string> = [];
      const first = yield* initializeConfiguration(root).pipe(Effect.withLogger(stepLogger(steps)));
      assert.deepEqual(steps, ["read passed", "parse passed", "store passed", "read passed"]);
      assert.equal(first.number, 1);
      assert.deepEqual(first.instance.config.repos, []);
      assert.equal(Option.isNone(first.instance.config.operator), true);
      const entries = yield* fs.readDirectory(root);
      assert.deepEqual(entries, []);
      steps.length = 0;
      const second = yield* initializeConfiguration(root).pipe(
        Effect.withLogger(stepLogger(steps)),
      );
      assert.deepEqual(steps, ["read passed"]);
      assert.equal(second.number, first.number);
      assert.equal((yield* (yield* ConfigurationStore).list(Option.none())).length, 1);
    }).pipe(Effect.scoped, Effect.provide(services)),
  ));

it("migrates a version 1 store as a timed store step and reads the migrated revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-migrate-setup-" });
      const store = yield* ConfigurationStore;
      const config = yield* (yield* ConfigParser).parseUsineYaml(
        InstancePath.make("usine.yaml"),
        "version: 1\nrepos: [{ name: acme/project }]\n",
      );
      const legacy = LoadedInstance.make({
        config,
        agents: [],
        loops: [],
        warnings: [],
        invalidAgents: [],
        quarantinedLoops: [],
      });
      yield* store.commit({
        expected: (yield* store.read).number,
        actor: Option.none(),
        message: Option.some("Part 1 configuration"),
        changes: configurationDiff([], configurationEntities(legacy)),
      });
      const steps: Array<string> = [];
      const migrated = yield* initializeConfiguration(InstanceDirectory.make(directory)).pipe(
        Effect.withLogger(stepLogger(steps)),
      );
      assert.deepEqual(steps, ["read passed", "store passed", "read passed"]);
      assert.equal(migrated.number, 2);
      assert.equal(migrated.instance.config.version, 2);
    }).pipe(Effect.scoped, Effect.provide(services)),
  ));
