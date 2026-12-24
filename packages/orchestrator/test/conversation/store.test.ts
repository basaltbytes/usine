import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { memoryConversationStoreLayer } from "../../src/conversation/memory.ts";
import { sqliteConversationStoreLayer } from "../../src/conversation/sqlite/store.ts";
import { ConversationStore } from "../../src/conversation/store.ts";
import { conversationArchiveContract } from "./archive/contract.ts";
import {
  conversationOf,
  conversationStoreContract,
  member,
  postTo,
  type StoreAdapter,
} from "./contract.ts";

/** Reopening returns the same in-memory store, as a process that never restarted would. */
const memoryAdapter: StoreAdapter = {
  name: "memory",
  fixture: Layer.build(memoryConversationStoreLayer).pipe(
    Effect.map((context) => ({ open: Layer.succeedContext(context) })),
  ),
};

const sqliteAdapter: StoreAdapter = {
  name: "sqlite",
  fixture: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-conversation-contract-",
    });
    return {
      open: Layer.fresh(
        sqliteConversationStoreLayer.pipe(
          Layer.provide(SqliteClient.layer({ filename: `${directory}/runtime.sqlite` })),
          Layer.orDie,
        ),
      ),
    };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
};

for (const adapter of [memoryAdapter, sqliteAdapter]) {
  conversationStoreContract(adapter);
  conversationArchiveContract(adapter);
}

it.effect("stores no archive when its read marker can't be written", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ConversationStore;
    const conversation = conversationOf("c1", 1);
    yield* store.create(conversation, postTo(conversation, "t1", 1, "first"), []);
    yield* sql`CREATE TRIGGER refuse_reads BEFORE INSERT ON usine_conversation_reads BEGIN SELECT RAISE(ABORT, 'refused'); END`;
    const refused = yield* store
      .archive(conversation.id, member.id, conversation.createdAt)
      .pipe(Effect.flip);
    assert.strictEqual(refused._tag, "ConversationStoreError");
    const [summary] = yield* store.list(Option.none(), Option.some(member.id));
    assert.deepStrictEqual(summary?.archived, Option.some(false));
  }).pipe(
    Effect.provide(
      sqliteConversationStoreLayer.pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);
