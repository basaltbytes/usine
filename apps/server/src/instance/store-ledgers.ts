import { configurationLedger, configurationUpgradeLedger } from "@usine/config/sqlite";
import { attemptJournalLedger } from "@usine/durable/coordinator/sqlite";
import type { StoreLedgers } from "@usine/engine/local-sqlite";
import { computerLedger } from "@usine/orchestrator/computers/sqlite";
import { permissionLedger } from "@usine/orchestrator/conversation/permissions/sqlite";
import { conversationLedger } from "@usine/orchestrator/conversation/sqlite";
import { eventJournalLedger } from "@usine/orchestrator/conversation/sqlite/events";
import { walkthroughReviewLedger } from "@usine/orchestrator/walkthrough-review/sqlite";
import { accessLedger } from "../auth/access.ts";
import { authLedger } from "../auth/sqlite.ts";

/** The migration ledgers in the runtime store, beside those of the engine. */
export const storeLedgers: StoreLedgers = {
  atStart: [
    configurationLedger,
    configurationUpgradeLedger,
    authLedger,
    accessLedger,
    walkthroughReviewLedger,
  ],
  inRuntime: [
    attemptJournalLedger,
    conversationLedger,
    eventJournalLedger,
    permissionLedger,
    computerLedger,
  ],
};
