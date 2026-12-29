import { NodeServices } from "@effect/platform-node";
import {
  Configuration,
  type ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  ConfigurationStoreError,
} from "@usine/config/configuration";
import { InstanceFolder } from "@usine/config/instance-folder";
import { ConfigParser } from "@usine/config/parser";
import type { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, Layer, Path, Option, Stream } from "effect";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { celWithStreams } from "./streams.ts";

const instanceFolderLayer = InstanceFolder.layer.pipe(
  Layer.provideMerge(ConfigParser.layer.pipe(Layer.provide(celWithStreams))),
  Layer.provide(NodeServices.layer),
);

/** Writes each `[path, contents]` pair under `root`, creating the folders it needs. */
export const writeInstanceFiles = Effect.fn("test.writeInstanceFiles")(function* (
  root: InstanceDirectory,
  files: ReadonlyArray<readonly [string, string]>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [file, contents] of files) {
    const target = path.join(root, file);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, contents);
  }
});

/**
 * The reloadable current instance over the folder at `root`, loaded as `usine up` loads it, with
 * its configuration store, which reads the folder again each time. The store's `changes` stream yields `revisions`, then never ends.
 */
export const reloadableInstanceLayer = (
  root: InstanceDirectory,
  revisions: ReadonlyArray<ConfigurationRevision> = [],
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const folder = yield* InstanceFolder;
      const initial = yield* folder.load(root);
      const number = ConfigurationRevisionNumber.make(1);
      const unused = () => Effect.die("unused store operation");
      return CurrentInstance.layer(root, initial, number).pipe(
        Layer.provideMerge(
          Layer.succeed(ConfigurationStore)({
            read: folder.load(root).pipe(
              Effect.mapBoth({
                onSuccess: (instance) =>
                  Configuration.make({ number, instance: Option.some(instance) }),
                onFailure: (cause) =>
                  ConfigurationStoreError.make({ operation: "test read", cause }),
              }),
            ),
            list: unused,
            revision: unused,
            commit: unused,
            changes: () => Stream.concat(Stream.fromIterable(revisions), Stream.never),
          }),
        ),
      );
    }),
  ).pipe(Layer.provide(instanceFolderLayer));
