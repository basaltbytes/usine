import {
  type Anchor,
  anchorOf,
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  MemberPost,
  MessageBody,
  TurnId,
} from "@usine/core/conversation";
import { jsonKey } from "@usine/core/json-key";
import { RepositoryName } from "@usine/core/repository";
import { CallTargets } from "../events/origin.ts";
import { EnginePersistenceError } from "@usine/engine/engine";
import { gitHubItemKey } from "@usine/github/item";
import { DateTime, Effect, Equal, Layer, Option, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Migrator, SqlClient } from "effect/sql";
import { EventJournal, MatchRecord, type Subscription } from "../events/events.ts";

const encoded = Schema.fromJsonString(MatchRecord);
const records = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ key: Schema.String, value: encoded })),
);
const total = Schema.decodeUnknownEffect(Schema.Struct({ total: Schema.Int }));
const failure = (operation: string) => (cause: unknown) =>
  EnginePersistenceError.make({ operation, cause });
const dayOf = (at: DateTime.Utc) => DateTime.formatIso(at).slice(0, 10);

interface Group {
  readonly anchor: Anchor;
  readonly subscription: Subscription;
  readonly matches: Array<{
    readonly key: string;
    readonly value: MatchRecord;
    readonly subscription: Subscription;
  }>;
}

/** Uses the conversation store's connection so that charging a turn and posting it commit together. */
export const sqliteEventJournalLayer = Layer.effect(
  EventJournal,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    yield* Migrator.make({})({
      table: "usine_supervisor_event_migrations",
      loader: Migrator.fromRecord({
        "0001_matches": Effect.gen(function* () {
          yield* sql`CREATE TABLE usine_supervisor_matches (key TEXT PRIMARY KEY, value TEXT NOT NULL, turn TEXT, day TEXT, discarded INTEGER NOT NULL DEFAULT 0)`;
          yield* sql`CREATE INDEX usine_supervisor_pending ON usine_supervisor_matches (turn, discarded)`;
          yield* sql`CREATE INDEX usine_supervisor_day ON usine_supervisor_matches (day,turn)`;
          yield* sql`CREATE INDEX usine_supervisor_cycles ON usine_supervisor_matches (json_extract(value,'$.rule'),json_extract(value,'$.item'),json_extract(value,'$.generation'))`;
          yield* sql`CREATE TABLE usine_supervisor_effects (request TEXT NOT NULL, origin TEXT NOT NULL, through INTEGER, snapshot_after INTEGER, PRIMARY KEY(request,origin))`;
          yield* sql`CREATE INDEX usine_supervisor_origin ON usine_supervisor_effects (origin, through)`;
          yield* sql`CREATE INDEX usine_supervisor_snapshot ON usine_supervisor_effects (snapshot_after)`;
        }),
      }),
    });
    const countAt = (day: string) =>
      sql`SELECT count(DISTINCT turn) AS total FROM usine_supervisor_matches WHERE day=${day}`.pipe(
        Effect.flatMap(([row]) => total(row)),
        Effect.map(({ total }) => total),
      );
    const pending =
      sql`SELECT 1 FROM usine_supervisor_matches WHERE turn IS NULL AND discarded=0 LIMIT 1`.pipe(
        Effect.mapBoth({
          onSuccess: (rows) => rows.length > 0,
          onFailure: failure("read pending supervisor events"),
        }),
      );
    return EventJournal.of({
      pending,
      count: DateTime.now.pipe(
        Effect.map(dayOf),
        Effect.flatMap(countAt),
        Effect.mapError(failure("count daily supervisor turns")),
      ),
      // A worker or source preflight's effects appear in the first needs snapshot after it ends.
      observedNeeds: Effect.fn("SupervisorEvents.observedNeeds")(
        function* (started) {
          const at = yield* DateTime.now;
          yield* sql`UPDATE usine_supervisor_effects SET through=${DateTime.toEpochMillis(at)}, snapshot_after=NULL
          WHERE snapshot_after<=${DateTime.toEpochMillis(started)}`;
        },
        Effect.mapError(failure("close supervisor preflight effects")),
      ),
      effect: Effect.fn("SupervisorEvents.effect")(
        function* ({ id, call, state }) {
          if (state._tag === "Denied" || state._tag === "Waiting") return;
          yield* Effect.annotateCurrentSpan({
            operation: call.operation,
            request: id,
            state: state._tag,
          });
          const mark = (
            origin: string,
            through: number | null,
            snapshotAfter: number | null = null,
          ) =>
            sql`INSERT OR REPLACE INTO usine_supervisor_effects (request,origin,through,snapshot_after)
              VALUES (${id},${origin},${through},${snapshotAfter})`;
          const ended = state._tag === "Allowed" ? null : DateTime.toEpochMillis(state.endedAt);
          if (state._tag !== "Allowed") {
            yield* sql`DELETE FROM usine_supervisor_effects WHERE request=${id}`;
            const targets = yield* CallTargets;
            for (const { kind, origin } of targets ?? [])
              yield* mark(origin, kind === "item" ? ended : null);
            if (state._tag === "Failed" || state._tag === "Interrupted") return;
          }
          // The operation may name its target only after it starts. Wait for its result
          // before dispatching observations made while the target was unknown.
          if (
            state._tag === "Allowed" &&
            ["runAgain", "applyCiLabels", "callOperation"].includes(call.operation)
          )
            yield* mark("resolving", null);
          if (call.operation === "runAgain") return;
          const args = call.arguments;
          const {
            runId,
            owner,
            repository,
            item,
            body,
            worker,
            name: plugin,
          } = call.operation === "callOperation" && Schema.is(Schema.JsonObject)(args.parameters)
            ? args.parameters
            : args;
          const name = Schema.decodeUnknownOption(RepositoryName)(
            Schema.is(Schema.String)(owner) && Schema.is(Schema.String)(repository)
              ? owner + "/" + repository
              : Schema.is(Schema.JsonObject)(body)
                ? body.repository
                : undefined,
          );
          const number = Number(item);
          const key =
            Option.isSome(name) && Number.isSafeInteger(number) && number > 0
              ? gitHubItemKey(name.value, number)
              : undefined;
          if (Schema.is(Schema.String)(runId)) yield* mark(jsonKey(["run", runId]), null);
          else if (key !== undefined) yield* mark(jsonKey(["item", key]), ended);
          else if (Schema.is(Schema.String)(worker))
            yield* mark(jsonKey(["worker", worker]), null, ended);
          else if (call.operation === "runPluginPreflight" && Schema.is(Schema.String)(plugin))
            yield* mark(jsonKey(["source", plugin]), null, ended);
        },
        Effect.mapError(failure("record supervisor effect")),
      ),
      record: Effect.fn("SupervisorEvents.record")(
        function* (key, match) {
          yield* Effect.annotateCurrentSpan({ rule: match.rule, item: match.item });
          const value = yield* Schema.encodeEffect(encoded)(match);
          const saved =
            yield* sql`INSERT OR IGNORE INTO usine_supervisor_matches (key,value) VALUES (${key},${value}) RETURNING key`;
          if (saved.length > 0)
            yield* Effect.logDebug("Recorded a supervisor match", {
              rule: match.rule,
              item: match.item,
            });
        },
        Effect.mapError(failure("record supervisor event")),
      ),
      dispatch: Effect.fn("SupervisorEvents.dispatch")(
        function* (store, active, limit) {
          const at = yield* DateTime.now;
          const day = dayOf(at);
          if (
            (yield* sql`SELECT 1 FROM usine_supervisor_effects WHERE origin='resolving' LIMIT 1`)
              .length > 0
          )
            return [];
          const groups = new Map<string, Group>();
          const matches =
            yield* sql`SELECT key,value FROM usine_supervisor_matches WHERE turn IS NULL AND discarded=0 ORDER BY rowid`.pipe(
              Effect.flatMap(records),
            );
          yield* Effect.annotateCurrentSpan({ matches: matches.length });
          const discard = (key: string, reason: string) =>
            sql`UPDATE usine_supervisor_matches SET discarded=1 WHERE key=${key}`.pipe(
              Effect.andThen(Effect.logInfo("Skipped supervisor event", { key, reason })),
            );
          for (const { key, value } of matches) {
            const effects = yield* sql`SELECT 1 FROM usine_supervisor_effects
              WHERE origin=${value.origin} AND (through IS NULL OR through>=${value.changedAt}) LIMIT 1`;
            if (effects.length > 0) {
              yield* discard(key, "supervisor call");
              continue;
            }
            const subscription = active.find(
              ({ rule, revision }) => rule.name === value.rule && revision === value.revision,
            );
            if (subscription === undefined) {
              yield* discard(key, "rule paused, changed or inactive");
              continue;
            }
            const { rule, saver } = subscription;
            const anchor = yield* anchorOf(value.kind, value.reference).pipe(
              Effect.provideService(Digest.Digest, digest),
            );
            const groupKey = jsonKey([
              anchor.key,
              rule.scope._tag,
              rule.scope._tag === "Project" ? rule.scope.project : null,
              saver.member.id,
              saver.credential._tag === "PostedWithToken" ? saver.credential.tokenId : null,
            ]);
            const group: Group = groups.get(groupKey) ?? { anchor, subscription, matches: [] };
            group.matches.push({ key, value, subscription });
            groups.set(groupKey, group);
          }
          const queued: Array<Conversation> = [];
          let count = yield* countAt(day);
          for (const {
            anchor,
            subscription: { rule, saver },
            matches: pending,
          } of groups.values()) {
            const matches: Group["matches"] = [];
            for (const candidate of pending) {
              const {
                key,
                value,
                subscription: { rule },
              } = candidate;
              const [row] =
                yield* sql`SELECT count(DISTINCT turn) AS total FROM usine_supervisor_matches
          WHERE json_extract(value,'$.rule')=${rule.name} AND json_extract(value,'$.item')=${value.item}
          AND json_extract(value,'$.generation')=${value.generation}`;
              if ((yield* total(row)).total >= rule.maxCycles) {
                yield* discard(key, "item cycle budget exhausted");
                continue;
              }

              matches.push(candidate);
            }
            if (matches.length === 0) continue;
            if (Option.exists(limit, (max) => count >= max)) {
              for (const { key } of matches)
                yield* discard(key, "daily supervisor turn cap reached");
              continue;
            }
            const existing = (yield* store.list(Option.some(anchor.key), Option.none())).find(
              ({ conversation }) => Equal.equals(conversation.scope, rule.scope),
            );
            const conversation =
              existing?.conversation ??
              Conversation.make({
                id: yield* random.uuidV4().pipe(Effect.map((id) => ConversationId.make(id))),
                title: ConversationTitle.make(rule.name.slice(0, 200)),
                scope: rule.scope,
                anchor: Option.some(anchor),
                createdBy: saver.member.login,
                createdAt: at,
              });
            const busy =
              yield* sql`SELECT 1 FROM usine_conversation_turns AS t JOIN usine_supervisor_matches AS m ON m.turn=t.id
          WHERE t.conversation_id=${conversation.id} AND t.state IN ('Queued','Running') LIMIT 1`;
            if (busy.length > 0) continue;
            const turn = yield* random.uuidV4().pipe(Effect.map((id) => TurnId.make(id)));
            const summaries = new Map<string, number>();
            for (const {
              value,
              subscription: { rule },
            } of matches) {
              const summary = `Supervisor rule ${rule.name} (${value.description})\n\n${rule.instruction}`;
              summaries.set(summary, (summaries.get(summary) ?? 0) + 1);
            }
            const body = Array.from(summaries, ([summary, count]) =>
              count > 1 ? `${count} matches for ${summary}` : summary,
            ).join("\n\n");
            const post = MemberPost.make({
              conversation: conversation.id,
              turn,
              ...saver,
              at,
              format: defaultFormat,
              reply: defaultFormat,
              body: MessageBody.make(body),
              automatic: true,
            });
            if (existing !== undefined) yield* store.post(post);
            else yield* store.create(conversation, post);
            for (const { key } of matches)
              yield* sql`UPDATE usine_supervisor_matches SET turn=${turn}, day=${day} WHERE key=${key}`;
            count++;
            queued.push(conversation);
            yield* Effect.logInfo("Queued supervisor event turn", {
              turn,
              conversation: conversation.id,
              matches: matches.length,
              count,
            });
          }
          return queued;
        },
        sql.withTransaction,
        Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
        Effect.mapError(failure("queue supervisor event turns")),
      ),
    });
  }),
);
