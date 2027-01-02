import { stopPaths } from "./stop-paths.ts";
import { attemptJournalContract } from "./attempt-journal.ts";
import { harvestedOutcomeContract } from "./harvested-outcome.ts";
import { memoryAdapter } from "./memory.ts";
import { sqliteAdapter } from "./sqlite.ts";
import { attemptJournalWriteFailureContract } from "./write-failures.ts";

for (const adapter of [memoryAdapter, sqliteAdapter]) {
  attemptJournalContract(adapter);
  harvestedOutcomeContract(adapter);
}
attemptJournalWriteFailureContract(sqliteAdapter);
stopPaths(sqliteAdapter);
