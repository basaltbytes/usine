import type { SupervisorPlacementService } from "@usine/agents/supervisor";
import { ConfigurationStore, type ConfigurationRevision } from "@usine/config/configuration";
import { SupervisorRule, type UsineConfig } from "@usine/config/factory";
import { matchesSelector } from "@usine/config/selector";
import type { AccessScope } from "@usine/core/access";
import { AnchorKind, AnchorReference, type Conversation } from "@usine/core/conversation";
import { needStream, runStream } from "@usine/core/factory-event";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import type { PermissionRequest } from "@usine/core/permission-request";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { EnginePersistenceError } from "@usine/engine/engine";
import type { Observation, SubscribedLoop } from "@usine/plugin/source";
import { Context, DateTime, Effect, Equal, Layer, Option, Ref, Schema } from "effect";
import type { Actor } from "../permissions/acting.ts";
import type { ConversationStore } from "../store.ts";

export interface Subscription {
  readonly rule: SupervisorRule;
  readonly revision: number;
  readonly saver: Actor;
  readonly source: SubscribedLoop;
}

export const MatchRecord = Schema.Struct({
  rule: Schema.String,
  revision: Schema.Int,
  kind: AnchorKind,
  reference: AnchorReference,
  item: Schema.String,
  generation: Schema.Int,
  description: Schema.String,
  origin: Schema.String,
  changedAt: Schema.Int,
});
export type MatchRecord = typeof MatchRecord.Type;

type Failure = EnginePersistenceError;
export class EventJournal extends Context.Service<
  EventJournal,
  {
    readonly record: (key: string, match: MatchRecord) => Effect.Effect<void, Failure>;
    readonly count: Effect.Effect<number, Failure>;
    readonly pending: Effect.Effect<boolean, Failure>;
    readonly dispatch: (
      store: ConversationStore["Service"],
      active: ReadonlyArray<Subscription>,
      limit: Option.Option<number>,
    ) => Effect.Effect<ReadonlyArray<Conversation>, Failure>;
    readonly effect: (request: PermissionRequest) => Effect.Effect<void, Failure>;
    readonly observedNeeds: (started: DateTime.Utc) => Effect.Effect<void, Failure>;
  }
>()("@usine/orchestrator/conversation/events/events/EventJournal") {}

type Access = (
  saver: Actor,
  scope: AccessScope,
  placement?: SupervisorPlacementService,
) => Effect.Effect<boolean>;

export class SupervisorEvents extends Context.Service<
  SupervisorEvents,
  {
    readonly active: (
      config: UsineConfig,
      placement?: SupervisorPlacementService,
    ) => Effect.Effect<ReadonlyArray<Subscription>, Failure>;
    readonly journal: EventJournal["Service"];
  }
>()("@usine/orchestrator/conversation/events/events/SupervisorEvents") {
  static readonly layer = (access: Access) =>
    Layer.effect(
      SupervisorEvents,
      Effect.gen(function* () {
        const history = yield* ConfigurationStore;
        const journal = yield* EventJournal;
        const cache = yield* Ref.make<
          | {
              readonly config: UsineConfig;
              readonly saves: ReadonlyMap<string, ConfigurationRevision>;
            }
          | undefined
        >(undefined);
        const active = Effect.fn("SupervisorEvents.active")(function* (
          config: UsineConfig,
          placement?: SupervisorPlacementService,
        ) {
          if (!config.rules.some((rule) => !rule.paused)) return [];
          const cached = yield* Ref.get(cache);
          const readSaves = Effect.gen(function* () {
            const revisions = yield* history
              .list(Option.none())
              .pipe(
                Effect.mapError((error) =>
                  EnginePersistenceError.make({ operation: error.operation, cause: error.cause }),
                ),
              );
            const saves = new Map<string, ConfigurationRevision>();
            for (const revision of revisions)
              for (const { key, after } of revision.changes) {
                if (key.kind !== "rule") continue;
                // A reload can lag behind a commit. Never run old instructions as a new saver.
                const current = config.rules.find((rule) => rule.name === key.identifier);
                const stored = Option.flatMap(after, Schema.decodeUnknownOption(SupervisorRule));
                if (Option.exists(stored, (rule) => Equal.equals(current, rule)))
                  saves.set(key.identifier, revision);
                else saves.delete(key.identifier);
              }
            yield* Ref.set(cache, { config, saves });
            return saves;
          });
          const saves = cached?.config === config ? cached.saves : yield* readSaves;
          const subscriptions: Array<Subscription> = [];
          for (const rule of config.rules) {
            if (rule.paused) continue;
            const saved = saves.get(rule.name);
            if (
              saved?.saver === undefined ||
              !(yield* access(saved.saver, rule.scope, placement))
            ) {
              yield* Effect.logDebug("Supervisor rule inactive because its saver cannot post", {
                rule: rule.name,
              });
              continue;
            }
            const { scope, trigger } = rule;
            const repositories = config.repos
              .filter(
                (repo) =>
                  matchesSelector(rule.selector, repo) &&
                  (scope._tag === "Instance" ||
                    config.projects.some(
                      (project) => project.id === scope.project && project.includes(repo.name),
                    )),
              )
              .map((repo) => repo.name);
            subscriptions.push({
              rule,
              revision: saved.number,
              saver: saved.saver,
              source: {
                name: LoopName.make("usine.rule:" + rule.name),
                stream: trigger.on,
                settings: trigger.settings,
                label: trigger.label,
                without: trigger.without,
                repositories,
                key: jsonKey([rule.name, saved.number]),
                since: saved.time,
                backfill: false,
              },
            });
          }
          yield* Effect.annotateCurrentSpan({ active: subscriptions.length });
          return subscriptions;
        });
        return { active, journal };
      }),
    );
}

const repositoryOfNeed = Schema.decodeUnknownOption(
  Schema.Struct({
    repository: Schema.optionalKey(RepositoryName),
    ask: Schema.optionalKey(Schema.Struct({ repository: RepositoryName })),
  }),
);
const failureRepository = Schema.decodeUnknownOption(Schema.Struct({ repository: RepositoryName }));
const runOf = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

/** Resolves a need's repository from the entry. The stream itself has no work repository. */
export const eventMatch = (
  { rule, revision, source }: Subscription,
  observation: Observation,
): Option.Option<MatchRecord> => {
  const { stream, payload, item, changedAt, loops } = observation;
  if (
    stream !== source.stream ||
    Option.exists(loops, (names) => !names.includes(source.name)) ||
    Option.exists(changedAt, (at) => DateTime.isLessThan(at, source.since))
  )
    return Option.none();
  if (stream === needStream && payload.kind === "PermissionRequestNeed") return Option.none();
  const need =
    stream === needStream ? Option.getOrUndefined(repositoryOfNeed(payload.need)) : undefined;
  const entry = Schema.is(Schema.JsonObject)(payload.need) ? payload.need : {};
  const repository =
    Option.getOrUndefined(observation.repository) ??
    need?.repository ??
    need?.ask?.repository ??
    (stream === needStream
      ? Option.getOrUndefined(failureRepository(entry.failure))?.repository
      : undefined);
  if (
    repository === undefined
      ? rule.scope._tag === "Project" || Option.isSome(rule.selector)
      : !source.repositories.some(
          (name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
        )
  )
    return Option.none();
  const run =
    stream === runStream
      ? Option.getOrUndefined(runOf(payload.run))?.id
      : stream === needStream && Schema.is(Schema.String)(payload.run)
        ? payload.run
        : undefined;
  const kind = AnchorKind.make(run === undefined ? "item" : "run");
  const description = stream === needStream ? String(payload.kind) : stream;
  const origin =
    run !== undefined
      ? jsonKey(["run", run])
      : stream !== needStream
        ? jsonKey(["item", item])
        : Schema.is(Schema.String)(entry.worker)
          ? jsonKey(["worker", entry.worker])
          : Schema.is(Schema.String)(entry.source)
            ? jsonKey(["source", entry.source])
            : Schema.is(Schema.JsonObject)(entry.ask) && Schema.is(Schema.String)(entry.ask.id)
              ? jsonKey(["ask", entry.ask.id])
              : jsonKey(["need", item]);
  const timestamp = Option.match(changedAt, { onNone: () => 0, onSome: DateTime.toEpochMillis });
  return Option.map(Schema.decodeOption(AnchorReference)(run ?? item), (reference) => ({
    rule: rule.name,
    revision,
    kind,
    reference,
    item,
    generation: observation.cycleGeneration,
    description,
    origin,
    changedAt: timestamp,
  }));
};
