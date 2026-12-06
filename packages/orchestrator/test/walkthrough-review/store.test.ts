import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, FileSystem, Layer } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { memoryWalkthroughReviewStoreLayer } from "../../src/walkthrough-review/memory.ts";
import { sqliteWalkthroughReviewStoreLayer } from "../../src/walkthrough-review/sqlite.ts";
import { type StoreAdapter, walkthroughReviewStoreContract } from "./contract.ts";

/** Reopening returns the same in-memory store, as a process that never restarted would. */
const memoryAdapter: StoreAdapter = {
  name: "memory",
  fixture: Layer.build(memoryWalkthroughReviewStoreLayer).pipe(
    Effect.map((context) => ({ open: Layer.succeedContext(context) })),
  ),
};

const sqliteAdapter: StoreAdapter = {
  name: "sqlite",
  fixture: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-walkthrough-review-contract-",
    });
    return {
      open: Layer.fresh(
        sqliteWalkthroughReviewStoreLayer.pipe(
          Layer.provide(SqliteClient.layer({ filename: `${directory}/runtime.sqlite` })),
          Layer.orDie,
        ),
      ),
    };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
};

for (const adapter of [memoryAdapter, sqliteAdapter]) walkthroughReviewStoreContract(adapter);
