import type { SupervisorPlacementService } from "@usine/agents/supervisor";
import { ConfigurationStore, type ConfigurationRevision } from "@usine/config/configuration";
import { SupervisorRule, type UsineConfig } from "@usine/config/factory";
import { matchesSelector } from "@usine/config/selector";
import { permits, type PermissionGrant } from "@usine/core/access";
import { NeedView } from "@usine/api/needs";
import { ConfigurationRevisionNumber, ConfigurationEntityId } from "@usine/core/configuration";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { CiFixState, pullRequestStreamName } from "@usine/github/items";
import { ItemKey } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import { EventOrigin, originOf } from "./origin.ts";
import {
  AnchorKind,
  AnchorReference,
  type ConversationId,
  type TurnId,
} from "@usine/core/conversation";
import { needStream, runStream } from "@usine/core/factory-event";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import type { PermissionRequest } from "@usine/core/permission-request";
import { CommitSha, canonicalRepositoryName } from "@usine/core/repository";
import { EnginePersistenceError } from "@usine/engine/engine";
import type { Observation, SubscribedLoop } from "@usine/plugin/source";
import { Context, DateTime, Effect, Equal, Layer, Option, Ref, Schema } from "effect";
import type { Actor } from "../permissions/acting.ts";

export interface Subscription {
  readonly rule: SupervisorRule;
  readonly revision: ConfigurationRevisionNumber;
  readonly grants: ReadonlyArray<PermissionGrant>;
  readonly saver: Actor;
  readonly source: SubscribedLoop;
}

export const MatchRecord = Schema.Struct({
  rule: ConfigurationEntityId,
  revision: ConfigurationRevisionNumber,
  kind: AnchorKind,
  reference: AnchorReference,
  item: ItemKey,
  generation: CycleGeneration,
  description: Schema.String,
  origin: EventOrigin,
  related: Schema.optional(EventOrigin),
  changedAt: Schema.DateTimeUtcFromMillis,
});
export type MatchRecord = typeof MatchRecord.Type;

type Failure = EnginePersistenceError;
export class EventJournal extends Context.Service<
  EventJournal,
  {
    readonly record: (key: string, match: MatchRecord) => Effect.Effect<void, Failure>;
    readonly count: Effect.Effect<number, Failure>;
    readonly pending: Effect.Effect<boolean, Failure>;
    readonly transaction: <A>(work: Effect.Effect<A, Failure>) => Effect.Effect<A, Failure>;
    readonly resolving: Effect.Effect<boolean, Failure>;
    readonly matches: Effect.Effect<
      ReadonlyArray<{
        readonly key: string;
        readonly value: MatchRecord;
        readonly suppressed: boolean;
      }>,
      Failure
    >;
    readonly cycles: (match: MatchRecord) => Effect.Effect<number, Failure>;
    readonly busy: (conversation: ConversationId) => Effect.Effect<boolean, Failure>;
    readonly discard: (key: string) => Effect.Effect<void, Failure>;
    readonly charge: (key: string, turn: TurnId, at: DateTime.Utc) => Effect.Effect<void, Failure>;
    readonly effect: (request: PermissionRequest) => Effect.Effect<void, Failure>;
    readonly awaitingSnapshot: Effect.Effect<boolean, Failure>;
    readonly observedChecks: (
      origin: EventOrigin,
      changedAt: DateTime.Utc,
    ) => Effect.Effect<void, Failure>;
    readonly observedNeeds: (
      started: DateTime.Utc,
      openRuns: ReadonlyArray<RunId>,
    ) => Effect.Effect<void, Failure>;
  }
>()("@usine/orchestrator/conversation/events/events/EventJournal") {}

type Access = (saver: Actor) => Effect.Effect<ReadonlyArray<PermissionGrant>, Failure>;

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
              readonly next: ConfigurationRevisionNumber;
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
            yield* Ref.set(cache, {
              config,
              saves,
              next: ConfigurationRevisionNumber.make((revisions.at(-1)?.number ?? 0) + 1),
            });
            return saves;
          });
          const current =
            cached?.config === config &&
            (yield* history.revision(cached.next).pipe(
              Effect.mapBoth({
                onSuccess: Option.isNone,
                onFailure: ({ operation, cause }) =>
                  EnginePersistenceError.make({ operation, cause }),
              }),
            ));
          const saves = current ? cached.saves : yield* readSaves;
          const subscriptions: Array<Subscription> = [];
          for (const rule of config.rules) {
            if (rule.paused) continue;
            const saved = saves.get(rule.name);
            const grants = saved?.saver === undefined ? [] : yield* access(saved.saver);
            if (
              saved?.saver === undefined ||
              !permits(grants, "read", rule.scope) ||
              !permits(grants, "operate", rule.scope) ||
              (placement !== undefined && Option.isSome(placement.refusal(grants)))
            ) {
              yield* Effect.logInfo("Supervisor rule inactive because its saver cannot post", {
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
              grants,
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

const decodeNeed = Schema.decodeUnknownOption(NeedView);
const decodeRun = Schema.decodeUnknownOption(Schema.Struct({ id: RunId }));

const needRepository = (need: NeedView) => {
  switch (need._tag) {
    case "SourceFailureNeed":
      return Option.getOrUndefined(need.failure.repository);
    case "BoardProjectionNeed":
      return need.failure.repository;
    case "CycleBudgetNeed":
      return need.ask.repository;
    default:
      return "repository" in need ? need.repository : undefined;
  }
};

const needOrigin = (need: NeedView) => {
  switch (need._tag) {
    case "SourceFailureNeed":
      return originOf({ kind: "source", id: need.source });
    case "BoardProjectionNeed":
      return originOf({ kind: "item", id: need.failure.itemKey });
    case "CycleBudgetNeed":
      return originOf({ kind: "ask", id: need.ask.id });
    // Their `worker` runs the attempt; the need isn't about it.
    case "ApprovalNeed":
    case "BackgroundWaitNeed":
    case "RunFailureNeed":
      return originOf({ kind: "need", key: need.attention });
    default:
      return "worker" in need
        ? originOf({ kind: "worker", id: need.worker })
        : originOf({ kind: "need", key: need.attention });
  }
};

const decodeHead = Schema.decodeUnknownOption(CommitSha);
const decodeRollup = Schema.decodeUnknownOption(CiFixState.fields.statusCheckRollup);
const checksOrigin = ({ stream, item, payload }: Observation) =>
  stream === pullRequestStreamName
    ? Option.map(decodeHead(payload.headRefOid), (head) =>
        originOf({ kind: "checks", id: item, head }),
      )
    : Option.none<EventOrigin>();

export const observeChecks = (journal: EventJournal["Service"], observation: Observation) => {
  const origin = checksOrigin(observation);
  const { changedAt, payload } = observation;
  if (Option.isNone(origin) || Option.isNone(changedAt)) return Effect.void;
  const rollup = Option.getOrNull(decodeRollup(payload.statusCheckRollup));
  if (rollup === null || rollup.state === "PENDING" || rollup.state === "EXPECTED")
    return Effect.void;
  return journal.observedChecks(origin.value, changedAt.value);
};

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
  const need = stream === needStream ? Option.getOrUndefined(decodeNeed(payload.need)) : undefined;
  if (
    stream === needStream &&
    (need === undefined || need._tag === "PermissionRequestNeed" || need._tag !== payload.kind)
  )
    return Option.none();
  const repository =
    need === undefined ? Option.getOrUndefined(observation.repository) : needRepository(need);
  if (
    repository === undefined
      ? rule.scope._tag === "Project" || Option.isSome(rule.selector)
      : !source.repositories.some(
          (name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
        )
  )
    return Option.none();
  const run =
    need !== undefined && "runId" in need
      ? need.runId
      : stream === runStream
        ? Option.getOrUndefined(decodeRun(payload.run))?.id
        : undefined;
  if (stream === runStream && run === undefined) return Option.none();
  const kind = AnchorKind.make(run === undefined ? "item" : "run");
  const description = need?._tag ?? stream;
  const origin =
    run !== undefined
      ? originOf({ kind: "run", id: run })
      : need !== undefined
        ? needOrigin(need)
        : originOf({ kind: "item", id: item });
  const related =
    need !== undefined
      ? originOf({ kind: "need", key: need.attention })
      : Option.getOrUndefined(checksOrigin(observation));
  return Option.map(Schema.decodeOption(AnchorReference)(run ?? item), (reference) => ({
    rule: ConfigurationEntityId.make(rule.name),
    revision,
    kind,
    reference,
    item,
    generation: observation.cycleGeneration,
    description,
    origin,
    related,
    changedAt: Option.getOrElse(changedAt, () => DateTime.makeUnsafe(0)),
  }));
};
