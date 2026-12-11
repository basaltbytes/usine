import type { PluginName } from "@usine/core/plugin";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  type Scope,
} from "effect";

/** How many hinted repositories a slow subscriber keeps; older ones are dropped. */
const HINT_CAPACITY = 64;

/** When a plugin last finished a full read of one repository, and last had a signal about it. */
interface RepositoryStatus {
  readonly repository: RepositoryName;
  /** When the source last finished a full read of the repository. */
  readonly completedAt: Option.Option<DateTime.Utc>;
  /** When a delivery last named the repository. */
  readonly signalAt: Option.Option<DateTime.Utc>;
}

/** What the core knows about one plugin's source in this process. */
export interface SourceReport {
  /** The repositories the source read or had a signal about, by canonical name. */
  readonly repositories: ReadonlyMap<string, RepositoryStatus>;
  /** When the core last asked the source to re-read something. */
  readonly refreshedAt: Option.Option<DateTime.Utc>;
}

const emptyReport: SourceReport = { repositories: new Map(), refreshedAt: Option.none() };

/**
 * Returns when the source of `report` last had a hint to read its tool: the latest signal about
 * any repository or request to re-read something, or `None` before the first one.
 */
export const lastHintAt = (report: SourceReport): Option.Option<DateTime.Utc> => {
  const times = [
    ...Option.toArray(report.refreshedAt),
    ...[...report.repositories.values()].flatMap(({ signalAt }) => Option.toArray(signalAt)),
  ];
  return Arr.isArrayNonEmpty(times) ? Option.some(Arr.max(times, DateTime.Order)) : Option.none();
};

/**
 * The status reports of every plugin's source, kept in memory per plugin and repository: when a
 * full read finished, when a delivery named a repository, and when the core asked for a re-read.
 */
export class SourceStatus extends Context.Service<
  SourceStatus,
  {
    /** Records that `plugin` finished a full read of `repository` now. */
    readonly completed: (plugin: PluginName, repository: RepositoryName) => Effect.Effect<void>;
    /** Records that a delivery to `plugin` named `repository` now. */
    readonly signal: (plugin: PluginName, repository: RepositoryName) => Effect.Effect<void>;
    /** Records that the core asked `plugin`'s source to re-read something of `repository` now. */
    readonly refreshed: (plugin: PluginName, repository: RepositoryName) => Effect.Effect<void>;
    /**
     * Subscribes, for the life of the scope, to the repositories that a signal or a refresh names
     * from now on, such as the core's CI reconcile does. A subscriber that falls behind loses the
     * oldest ones.
     */
    readonly hints: Effect.Effect<PubSub.Subscription<RepositoryName>, never, Scope.Scope>;
    /** The report of `plugin`; empty before its first report in this process. */
    readonly report: (plugin: PluginName) => Effect.Effect<SourceReport>;
  }
>()("@usine/orchestrator/plugins/source/status/SourceStatus") {
  static readonly layer = Layer.effect(
    SourceStatus,
    Effect.gen(function* () {
      const reports = yield* Ref.make<ReadonlyMap<PluginName, SourceReport>>(new Map());
      const hinted = yield* PubSub.sliding<RepositoryName>(HINT_CAPACITY);

      const update = (plugin: PluginName, change: (report: SourceReport) => SourceReport) =>
        Ref.update(reports, (byPlugin) =>
          new Map(byPlugin).set(plugin, change(byPlugin.get(plugin) ?? emptyReport)),
        );

      const updateRepository = (
        plugin: PluginName,
        repository: RepositoryName,
        change: (status: RepositoryStatus, now: DateTime.Utc) => RepositoryStatus,
      ) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const key = canonicalRepositoryName(repository);
          yield* update(plugin, (report) => ({
            ...report,
            repositories: new Map(report.repositories).set(
              key,
              change(
                report.repositories.get(key) ?? {
                  repository,
                  completedAt: Option.none(),
                  signalAt: Option.none(),
                },
                now,
              ),
            ),
          }));
        });

      const completed = Effect.fn("SourceStatus.completed")(function* (
        plugin: PluginName,
        repository: RepositoryName,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, repository });
        yield* updateRepository(plugin, repository, (status, now) => ({
          ...status,
          completedAt: Option.some(now),
        }));
      });

      const signal = Effect.fn("SourceStatus.signal")(function* (
        plugin: PluginName,
        repository: RepositoryName,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, repository });
        yield* updateRepository(plugin, repository, (status, now) => ({
          ...status,
          signalAt: Option.some(now),
        }));
        yield* PubSub.publish(hinted, repository);
      });

      const refreshed = Effect.fn("SourceStatus.refreshed")(function* (
        plugin: PluginName,
        repository: RepositoryName,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, repository });
        const now = yield* DateTime.now;
        yield* update(plugin, (report) => ({ ...report, refreshedAt: Option.some(now) }));
        yield* PubSub.publish(hinted, repository);
      });

      const report = (plugin: PluginName) =>
        Ref.get(reports).pipe(Effect.map((byPlugin) => byPlugin.get(plugin) ?? emptyReport));

      return { completed, signal, refreshed, report, hints: PubSub.subscribe(hinted) };
    }),
  );
}
