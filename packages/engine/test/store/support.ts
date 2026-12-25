import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import type { RunDatabase } from "../../src/database/database.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { RunStore } from "../../src/store/store.ts";
import { undeclaredPools } from "../support.ts";

export { lifecycleSubmission, testAgent } from "./fixtures.ts";

const openRunStore = (directory: InstanceDirectory) =>
  RunStore.layer.pipe(
    Layer.provideMerge(localSqliteLayer(directory)),
    Layer.provide(undeclaredPools),
  );

/** Runs `use` with a layer that opens the same database again each time it is provided. */
export const withRestartableStore = <A, E, R>(
  use: (store: ReturnType<typeof openRunStore>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-store-lifecycle-",
    });
    return yield* use(openRunStore(InstanceDirectory.make(directory)));
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

export const withRunStore = <A, E>(
  effect: Effect.Effect<A, E, RunDatabase | RunStore | SqlClient.SqlClient>,
) => withRestartableStore((store) => effect.pipe(Effect.provide(store)));
