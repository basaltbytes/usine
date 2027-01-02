# Operator API

`scripts/usine-api.sh <METHOD> <path> [json-body]` adds the base URL and the token. The architecture page `docs/architecture/operator-surfaces.mdx` in the usine repository documents every field; the router in `packages/orchestrator/src/operator/http.ts` is the source of truth when the two disagree.

## Read

| Call | Gives |
| --- | --- |
| `GET /api/version` | Running server version. Also the auth probe. |
| `GET /api/overview` | `needsYou` (each entry has `_tag`, `runId`, `item`), projects with runs and board, loops with `paused`. |
| `GET /api/desk` | Attempts in flight, stalled items with reason, last 10 closed runs, worker slots and preflights, poll times. |
| `GET /api/runs/<runId>` | Run state, waits, `run.attempts` with their IDs, outcomes, and failure messages, worker, usage, and the first 1,500 characters of the task, result message, and report (`length` gives the whole length). No transcript rows. |
| `GET /api/runs/<runId>/text/<part>` | One page of the whole `task`, `result`, `report`, or `event` text: `text`, `offset`, `length`, `nextOffset`. Pass `nextOffset` as `offset` for the next page, until it is null. For `report`, `?attempt=<attemptId>` picks the attempt. |
| `GET /api/runs/<runId>/transcript` | One page of one attempt's transcript, newest entry first: `entries` (`sequence`, `kind`, `text`, `offset`, `length`) and `next`. Reads the newest attempt; `?attempt=<attemptId>` (an ID from the brief's `run.attempts`) reads an earlier one. Pass `next`'s `attempt`, `before`, and `offset` as query parameters for the page before it; `next` is null at that attempt's first entry. A page can end inside an entry: the rest comes on the next page with the same `sequence` and a later `offset`. |
| `GET /api/runs/<runId>/github-changes` | Comments, labels, and reviews the run posted. |
| `GET /api/projects/<owner>/<repo>/tasks/<item>` | The task around an issue or PR number: items, runs, posted comments. |
| `GET /api/statistics?window=7d` | Tasks done, time per task, first time right. `/api/statistics/runs` for per-loop and per-agent figures. |
| `GET /api/configuration` | Loops, agents, workers, repositories, labels, settings, quarantined entities with errors. |
| `GET /api/configuration/revisions` | Revision log. `/revisions/<n>` for one. |
| `GET /api/configuration/entities/<kind>/<name>` | `text` and `number`, the revision it was read at. Kinds: `loop`, `agent`, `worker`, `repository`, `label`, `settings` (name `instance`). |
| `GET /api/upgrade` | `running`, `channel`, `mode`, `available` (null when none), `phase`: `idle`, `waiting`, `installing`, `failed`, `message`, last `outcome`. |

## Act on runs

| Call | Body | Note |
| --- | --- | --- |
| `POST /api/runs/<id>/approve` | `{}` | 409 unless `Waiting`. |
| `POST /api/runs/<id>/retry` | `{}` | New attempt, same prompt. |
| `POST /api/runs/<id>/edit-and-retry` | `{"task":"...","agent":"<name>"}` | New prompt or agent. |
| `POST /api/runs/<id>/run-again` | `{"task":"...","agent":"<name>"}` | New run on a closed one; `CycleBlocked` when the budget is used. |
| `POST /api/runs/<id>/cancel` | `{}` | Salvages the worktree. |
| `POST /api/runs/<id>/resolve-failure` | `{"attemptId":"<runId>/<step>/<n>"}` | Clears the Needs entry. |
| `POST /api/runs/<id>/intervene` | `{"attemptId":"...","target":{"_tag":"Parent"},"action":{"_tag":"Steer","message":"..."}}` | The agent answers and goes on with its task. Also `Interrupt`, `Release`, and `OperatorMessage` (field `message`), which holds the parent: after it answers, send `Release` to take that answer as the report, or a `Steer` with `"release":true` to let it go on. Otherwise the attempt never ends. |
| `POST /api/cycle-budgets/reset` | `{"askId":"..."}` | `ask.id` of the `CycleBudgetNeed` entry. |
| `POST /api/attention/dismiss` | `{"id":"<need id>","revision":"<the need's JSON>"}` | Hides a Needs entry; `revision` is the `needsYou` entry serialized as a string (`jq '{id:$n.id,revision:($n\|tojson)}'`). `/undo` with the same body brings it back. |
| `POST /api/loops/<loop>/pause`, `/unpause` | none | |
| `POST /api/projects/<o>/<r>/items/<n>/lane` | `{"toLane":"<lane>"}` | Label swap on GitHub; use when `gh` label edits are refused. |
| `POST /api/workers/<name>/discard-leftovers` | none | Only for an undeclared worker with no running attempt. |

## Edit configuration

```sh
scripts/config-edit.sh loop review-pr            # opens the text in $EDITOR, writes it back with the current revision
scripts/config-edit.sh agent developer --file new-persona.md --message "raise effort"
```

Under the hood: `PUT /api/configuration/entities/<kind>/<name>` with `{"expected": <latest revision number>, "message": "...", "text": "..."}`. 409 `StaleRevision` means someone saved first; read again. 422 lists problems with field paths. `POST /api/configuration/loops/check` validates a loop draft and `/preview` renders its prompt; the web editor uses both, read their payload schemas in `packages/orchestrator/src/operator/configuration/` before calling them.

On the host, the same store answers to `usine config export <folder>`, `usine config import <folder> --message "..."`, and `usine config log`. Files in the instance folder are an import and export format; editing them changes nothing until an import.

## Upgrade

```sh
scripts/usine-api.sh GET /api/upgrade
scripts/usine-api.sh POST /api/upgrade '{}'                       # now, the default: restarts after a handover of at most 5 minutes, and running attempts resume
scripts/usine-api.sh POST /api/upgrade '{"version":"0.4.1-next.271"}'
scripts/usine-api.sh POST /api/upgrade '{"timing":"idle"}'        # waits for running attempts and defers every new attempt until then; DELETE /api/upgrade cancels it
```

No attempt starts after either request. The helper on a systemd host rolls back a version whose API does not answer within three minutes, together with the database copy it took after the old server stopped. A problem that shows later is not rolled back, so before a release that migrates storage, take `usine backup <path>` first. `ssh $USINE_SSH journalctl -u usine-upgrade.service -n 50` shows the helper's log, `journalctl -u usine.service --since -10m` the server's.

## Transcript queries

Read one attempt at a time: for each attempt in the brief's `run.attempts`, page `GET /api/runs/<runId>/transcript?attempt=<attemptId>` back to its first entry. Join the fragments that share a `sequence` in `offset` order, then sort the entries by `sequence` and search them. A `ToolStarted` entry's `text` holds the command and a `callId`; the `ToolFinished` entry with the same `callId` holds the output. Match by `callId`, not by order: parallel tool calls and child sessions interleave.

The runtime store is SQLite on the host (`.usine/runtime.sqlite`, table `usine_attempt_transcripts`), readable while the server runs, for a question that spans runs. The dogfood orchestrator has no `sqlite3` binary; copy the file out or use the API there.

`PoolRateLimitsUpdated` entries carry the harness plan's `usedPercent` and `resetsAt`; check the newest one before queuing a large batch on a subscription plan.
