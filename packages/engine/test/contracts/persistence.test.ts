// @module-tag timing
import { activityContract } from "./activity.ts";
import { attemptRecordsContract } from "./attempt-records.ts";
import { attentionContract } from "./attention.ts";
import { boardMovesContract } from "./board-moves.ts";
import { pullRequestMergesContract } from "./pull-request-merges.ts";
import { cursorContract } from "./cursor.ts";
import { cycleBudgetContract } from "./cycle-budget.ts";
import { interruptedAttemptsContract } from "./interrupted-attempts.ts";
import { itemProjectionContract } from "./item-projection.ts";
import { loopControlContract } from "./loop-control.ts";
import { loopLabelRecordsContract } from "./loop-label-records.ts";
import { loopSubscriptionsContract } from "./loop-subscriptions.ts";
import { repositoryLabelProjectionContract } from "./repository-label-projection.ts";
import { runReaderContract } from "./run-reader.ts";
import { runStoreContract } from "./run-store.ts";
import { sqliteAdapter } from "./sqlite.ts";
import { transcriptContract } from "./transcript.ts";

for (const adapter of [sqliteAdapter]) {
  activityContract(adapter);
  attentionContract(adapter);
  attemptRecordsContract(adapter);
  boardMovesContract(adapter);
  pullRequestMergesContract(adapter);
  cycleBudgetContract(adapter);
  cursorContract(adapter);
  itemProjectionContract(adapter);
  loopControlContract(adapter);
  loopLabelRecordsContract(adapter);
  loopSubscriptionsContract(adapter);
  repositoryLabelProjectionContract(adapter);
  runReaderContract(adapter);
  runStoreContract(adapter);
  interruptedAttemptsContract(adapter);
  transcriptContract(adapter);
}
