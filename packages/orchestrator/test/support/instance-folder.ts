import { NodeServices } from "@effect/platform-node";
import {
  Configuration,
  type ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  ConfigurationStoreError,
  configurationEntities,
} from "@usine/config/configuration";
import { ConfigFileError } from "@usine/config/file";
import { LoadedInstance } from "@usine/config/instance";
import { loopPath, QuarantinedStoredLoop } from "@usine/config/loop";
import { InstanceFolder } from "@usine/config/instance-folder";
import { ConfigParser } from "@usine/config/parser";
import type { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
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

/** Returns `instance` with the loops `names` as the store keeps them while their plugin isn't loaded. */
const withUnloaded = (instance: LoadedInstance, names: ReadonlyArray<string>): LoadedInstance =>
  LoadedInstance.make({
    ...instance,
    loops: instance.loops.filter(({ name }) => !names.includes(name)),
    quarantinedLoops: [
      ...instance.quarantinedLoops,
      ...configurationEntities(instance)
        .filter(({ key }) => key.kind === "loop" && names.includes(key.identifier))
        .map((entity) => {
          const file = loopPath(LoopName.make(entity.key.identifier));
          const error = ConfigFileError.make({
            file,
            stage: "schema",
            expression: Option.none(),
            message: "Expected a registered stream",
          });
          return QuarantinedStoredLoop.make({ file, error, entity });
        }),
    ],
  });

/**
 * The reloadable current instance over the folder at `root`, loaded as `usine up` loads it. The
 * store's `changes` stream yields `revisions`, then never ends. The plugin of the loops `unloaded`
 * isn't loaded.
 */
export const reloadableInstanceLayer = (
  root: InstanceDirectory,
  revisions: ReadonlyArray<ConfigurationRevision> = [],
  unloaded: ReadonlyArray<string> = [],
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const folder = yield* InstanceFolder;
      const load = Effect.map(folder.load(root), (instance) => withUnloaded(instance, unloaded));
      const initial = yield* load;
      const number = ConfigurationRevisionNumber.make(1);
      const unused = () => Effect.die("unused store operation");
      return CurrentInstance.layer(root, initial, number).pipe(
        Layer.provide(
          Layer.succeed(ConfigurationStore)({
            read: load.pipe(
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
