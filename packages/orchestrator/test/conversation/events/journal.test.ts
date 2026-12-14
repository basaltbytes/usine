import { journalContract } from "./contract.ts";
import { sqliteStores } from "./fixture.ts";
journalContract("SQLite", sqliteStores);
