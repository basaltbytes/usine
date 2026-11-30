import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { ConfigurationStore } from "@usine/config/configuration";
import { ConfigurationFolder } from "@usine/config/folder-codec";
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
