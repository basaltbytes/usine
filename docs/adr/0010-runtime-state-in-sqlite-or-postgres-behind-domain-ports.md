# Runtime state in SQLite or Postgres behind domain ports

usine keeps its runtime state behind domain ports: runs and the event ledger (`RunStore`, `RunReader`), item and label projections, cycle budgets, attention acknowledgements, cursors, loop control, board moves, step outputs (`StepOutputStore`), configuration (`ConfigurationStore`), members and sessions (`AuthStore`), and the coordinator's `AttemptJournal`. Services receive these ports through Effect layers, so none depends on a SQL dialect. Each port has a contract suite that every adapter of that port runs.

Two adapters are decided:

- **SQLite** for a self-hosted instance. It is built: every store uses one runtime database, `.usine/runtime.sqlite`, opened by one server process, so no database server is needed.
- **Postgres** for hosted instances with several tenants, for connection management and concurrent writers. It is decided (#896) and not built.

Each store adapter owns its schema and its migrations under a separate ledger, and keeps its dialect-specific SQL in one module: `packages/engine/src/database/dialect.ts` for the engine, and the store's `sqlite` module elsewhere. Dialects differ in JSON functions, indexes, and transactions, so each adapter needs its own review. Drizzle `sqlite-core` schemas generate the engine, configuration, and attempt journal migrations. Rows decode through Effect Schema at the port.

Losing the runtime database loses the dedup ledger, so polling acts again on matching items. `usine backup` copies it while the server runs. A restore needs the engine version that wrote the backup, because startup migrations change stored schemas.

The attempt journal keeps each attempt in the runtime database. usine doesn't open, back up, or remove `.usine/durable.sqlite`, where versions with a Pi parent kept their tasks, because usine doesn't delete an operator's data unasked.

For the same reason, pruning is opt-in. With `settings.output_retention_days` set, an hourly job deletes the step output bodies of Items closed or merged longer ago, because walkthroughs carry source code and grow without bound. Their metadata stays. Without the setting, nothing is deleted.

## Considered options

- **SQLite only**: no setup, but hosted tenancy needs concurrent writers.
- **Postgres only**: one dialect, but a database server before the first run.
- **One SQL schema generated for both dialects**: hides the differences that need review.
- **An XDG data directory**: the instance would span two locations.
- **Hand-written SQL for the engine's tables**: column names repeat across DDL, queries, and decoders.
- **Cloudflare D1**: Effect's D1 client has no transactions, which the run store needs. D1 stays possible behind the same ports.
