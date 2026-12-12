import {
  EffectHandlers,
  type EffectHandler,
  type EffectName,
  EffectRefusedError,
} from "@usine/plugin/effect";
import type { Source } from "@usine/core/expression";
import type { GitHubLabelName } from "@usine/core/label";
import { InvalidItemLabelsError } from "@usine/core/label";
import { type HandlerOutcome, trackHandler } from "./source/synchronous.ts";
import { describeWith, type SourceDescriptions } from "./source/descriptions.ts";
import { PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
import { CursorStore } from "@usine/engine/cursor";
import { LoopControl } from "@usine/engine/loop-control";
import { PluginError, type PluginHandlers } from "@usine/plugin";
import { type OperationHandler, type OperationName, Operations } from "@usine/plugin/operation";
import { type PluginPreflight, Preflight } from "@usine/plugin/preflight";
import {
  type ApprovalNotes,
  type CurrentItem,
  type ObservedItem,
  type RefreshHint,
  Sources,
  type SubscribedLoop,
  type TriggerSource,
} from "@usine/plugin/source";
import type { DeliveryRefused, WebhookDelivery } from "@usine/plugin/webhook";
import { jsonKey } from "@usine/core/json-key";
import {
  type Brand,
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  type Redacted,
  Ref,
  Result,
  Schema,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient } from "effect/http";
import { noApprovalNotes } from "../approval.ts";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { answerWithin, missingService, reasonOf } from "./bound.ts";
import {
  coreFailure,
  pluginFailed,
  pluginHandlerFailed,
  pluginRefused,
  pluginServiceUndeclared,
} from "./core-messages.ts";
import {
  type ConfiguredPlugin,
  hostContext,
  PluginSettingsSource,
  runtimeReferences,
  secretValues,
} from "./host/host.ts";
import { type HostServiceEntry, HostServices } from "./host/services.ts";
import { type SourceHandlers, TriggerIntakes } from "./intake/intake.ts";
import { type AnyPlugin, PluginRegistry } from "./registry.ts";
import { type CheckedProblem, PluginSettingsChecks } from "./settings-check/settings-check.ts";
import { PluginPreflights, type PreflightResult } from "./preflight/preflight.ts";
import { type PreflightFailed, preflightSupervision } from "./preflight/supervision.ts";
import { openSourceContext } from "./source/context.ts";
import { SourceFailures } from "./source/failures.ts";
import { SourceStatus } from "./source/status.ts";

/** A handler of a source that the core calls. */
export const SourceHandler = Schema.Literals([
  "current",
  "labels",
  "approval",
  "describe",
  "refresh",
  "delivered",
  "effect",
]);

export type SourceHandler = typeof SourceHandler.Type;

/**
 * A call into a plugin's handler that gave no answer: no plugin declares the stream, its plugin
 * isn't running, or it has no such handler (`unavailable`), or the handler timed out, failed, or
 * died. The supervisor reports the last three as a failure of the plugin.
 */
export class SourceHandlerError extends Schema.TaggedError<
  SourceHandlerError,
  Brand.Brand<"@usine/orchestrator/plugins/supervisor/SourceHandlerError">
>()("SourceHandlerError", {
  /** The plugin whose handler was called; `None` when no plugin declares `stream`. */
  plugin: Schema.Option(PluginName),
  /** The stream that the caller named; `None` for a call addressed to a plugin. */
  stream: Schema.Option(StreamName),
  handler: SourceHandler,
  reason: Schema.Literals(["unavailable", "timeout", "failure", "defect"]),
  message: Schema.String,
}) {}

/** How long `current`, `labels`, and `refresh` may take. */
const HANDLER_TIMEOUT = Duration.seconds(5);
/** How long `delivered` may take. */
const DELIVERY_TIMEOUT = Duration.seconds(2);
/** The delay before the first restart of a plugin that stopped. */
const FIRST_RESTART = Duration.toMillis(Duration.seconds(1));
/** The longest delay between two restarts. */
const LONGEST_RESTART = Duration.toMillis(Duration.minutes(5));
/** How long a plugin runs before its next restart waits `FIRST_RESTART` again. */
const STABLE_RUN = Duration.toMillis(Duration.minutes(5));

/** The key of the failure that the supervisor reports when a plugin stops. */
const STOPPED_KEY = "supervisor:stopped";
/** The key of the failure that the supervisor reports when it doesn't start a plugin. */
const REFUSED_KEY = "supervisor:refused";
const handlerKey = (handler: SourceHandler) => `supervisor:handler:${handler}`;

/** The key of the failure for a problem that a plugin's settings check found at `path`. */
const settingsKey = (path: ReadonlyArray<string | number>) => `settings:${path.join(".")}`;

/** Why a plugin's run ended. */
type Stopped =
  | { readonly _tag: "Failed"; readonly reason: string }
  /** The running plugin's settings changed; it starts again with the new ones at once. */
  | { readonly _tag: "Resettled" }
  | { readonly _tag: "Refused"; readonly reason: string }
  | PreflightFailed
  | { readonly _tag: "Undeclared"; readonly service: string }
  | {
      readonly _tag: "Unsettled";
      readonly problems: ReadonlyArray<CheckedProblem>;
      /** The entry whose settings the check found problems in. */
      readonly entry: ConfiguredPlugin;
    };

/** A handler failure of a synchronous handler, reported by the supervisor's own fiber. */
interface HandlerFailure {
  readonly plugin: PluginName;
  readonly handler: SourceHandler;
  readonly reason: string;
}

/** The optional host service of `unlisted` whose absence made a layer's build die, if any. */
const undeclaredService = (
  cause: Cause.Cause<unknown>,
  unlisted: ReadonlyArray<HostServiceEntry>,
): Option.Option<HostServiceEntry> =>
  Option.fromUndefinedOr(unlisted.find(({ tag }) => missingService(cause, tag.key)));

/**
 * Returns why `source` can't serve `plugin`'s streams, if it can't: a declared stream that it
 * doesn't serve, a stream that the plugin doesn't declare, an item stream without `current`, or a
 * stream with labels without `labels`.
 */
const unservedStreams = (
  plugin: AnyPlugin,
  source: Option.Option<TriggerSource>,
): Option.Option<string> => {
  const served = new Set<string>(
    Option.match(source, { onNone: () => [], onSome: (value) => value.streams }),
  );
  for (const stream of plugin.streams) {
    if (!served.has(stream.name)) {
      return Option.some(`it declares the stream ${stream.name}, which no source serves`);
    }
    if (Option.isSome(source) && stream.subject === "item" && Option.isNone(source.value.current)) {
      return Option.some(
        `its source has no current handler, which the item stream ${stream.name} needs`,
      );
    }
    if (Option.isSome(source) && stream.labels && Option.isNone(source.value.labels)) {
      return Option.some(`its source has no labels handler, which the stream ${stream.name} needs`);
    }
  }
  const declared = new Set<string>(plugin.streams.map(({ name }) => name));
  const undeclared = [...served].find((stream) => !declared.has(stream));
  return undeclared === undefined
    ? Option.none()
    : Option.some(`its source serves ${undeclared}, which its manifest doesn't declare`);
};

/**
 * Returns why `handlers` can't serve `plugin`'s operations, if they can't: a declared operation
 * without a handler, or a handler of an operation that the plugin doesn't declare.
 */
const unservedOperations = (
  plugin: AnyPlugin,
  handlers: ReadonlyMap<OperationName, OperationHandler>,
): Option.Option<string> => {
  const missing = plugin.operations.find(({ name }) => !handlers.has(name));
  if (missing !== undefined) {
    return Option.some(
      `it declares the operation ${missing.name}, which its layer has no handler for`,
    );
  }
  const declared = new Set<string>(plugin.operations.map(({ name }) => name));
  const undeclared = [...handlers.keys()].find((name) => !declared.has(name));
  return undeclared === undefined
    ? Option.none()
    : Option.some(`its layer has a handler for ${undeclared}, which its manifest doesn't declare`);
};

/** The handlers of a running plugin: its source, its operations, and its preflight. */
export interface RunningPlugin {
  readonly plugin: AnyPlugin;
  readonly effects?: ReadonlyMap<EffectName, EffectHandler>;
  readonly source: Option.Option<TriggerSource>;
  readonly operations: ReadonlyMap<OperationName, OperationHandler>;
  readonly preflight: Option.Option<Effect.Effect<PluginPreflight>>;
}

const runningNames = (running: ReadonlyMap<PluginName, RunningPlugin>): ReadonlySet<PluginName> =>
  new Set(running.keys());

/** The `unavailable` error of a call to `handler` of the plugin or stream that `target` names. */
const unavailable = (
  target: Pick<SourceHandlerError, "plugin" | "stream">,
  handler: SourceHandler,
  message: string,
) => SourceHandlerError.make({ ...target, handler, reason: "unavailable", message });

/**
 * Calls the handlers of the sources that the supervisor attaches while their plugins run, and
 * reports each handler that gives no answer as a failure of its plugin.
 */
const makeSources = Effect.gen(function* () {
  const registry = yield* PluginRegistry;
  const failures = yield* SourceFailures;
  const status = yield* SourceStatus;
  // The plugins that run, by name, with their handlers; read synchronously by `approval` and `describe`.
  const running = yield* SubscriptionRef.make<ReadonlyMap<PluginName, RunningPlugin>>(new Map());
  const runningPlugin = (plugin: PluginName) =>
    Option.fromUndefinedOr(SubscriptionRef.getUnsafe(running).get(plugin));
  const starts = new Map<PluginName, Deferred.Deferred<void>>();
  for (const plugin of registry.plugins) {
    const ready = yield* Deferred.make<void>();
    starts.set(plugin.name, ready);
  }
  const settled = (name: PluginName) => {
    const started = starts.get(name);
    return started === undefined
      ? Effect.void
      : Deferred.succeed(started, undefined).pipe(Effect.asVoid);
  };
  const handlerOutcomes = yield* Queue.unbounded<HandlerOutcome>();
  const trackApproval = trackHandler(handlerOutcomes, "approval");

  const reportHandlerFailure = Effect.fn("PluginSupervisor.reportHandlerFailure")(function* ({
    plugin,
    handler,
    reason,
  }: HandlerFailure) {
    yield* Effect.logWarning("A plugin's handler gave no answer; the caller gets a typed result", {
      plugin,
      handler,
      reason,
    });
    const failure = yield* coreFailure(
      pluginHandlerFailed,
      { plugin, handler, reason },
      { key: handlerKey(handler) },
    );
    yield* failures.report(plugin, failure);
  });

  /**
   * Runs `effect`, a call into `plugin`'s `handler`, for at most `bound`. A timeout, a defect, or
   * a failure that `isAnswer` doesn't accept is a failure of the plugin and a
   * `SourceHandlerError` for the caller.
   */
  const supervised = <A, E>(
    plugin: PluginName,
    handler: SourceHandler,
    effect: Effect.Effect<A, E>,
    isAnswer: (error: E) => boolean = () => false,
    bound: Duration.Duration = HANDLER_TIMEOUT,
  ): Effect.Effect<A, E | SourceHandlerError> =>
    Effect.gen(function* () {
      const exit = yield* answerWithin(effect, bound).pipe(Effect.exit);
      if (Exit.isSuccess(exit)) {
        if (Option.isSome(exit.value)) {
          yield* failures.clear(plugin, [handlerKey(handler)]);
          return exit.value.value;
        }
        const message = `it didn't answer within ${Duration.format(bound)}`;
        yield* reportHandlerFailure({ plugin, handler, reason: message });
        return yield* SourceHandlerError.make({
          plugin: Option.some(plugin),
          stream: Option.none(),
          handler,
          reason: "timeout",
          message,
        });
      }
      const failure = Cause.findErrorOption(exit.cause);
      if (Option.isSome(failure) && isAnswer(failure.value))
        return yield* Effect.fail(failure.value);
      const message = reasonOf(exit.cause);
      yield* reportHandlerFailure({ plugin, handler, reason: message });
      return yield* SourceHandlerError.make({
        plugin: Option.some(plugin),
        stream: Option.none(),
        handler,
        reason: Option.isSome(failure) ? "failure" : "defect",
        message,
      });
    });

  /** The running source of the plugin that declares `stream`. */
  const sourceOf = (stream: StreamName, handler: SourceHandler) =>
    Option.match(registry.owner(stream), {
      onNone: () =>
        Effect.fail(
          unavailable(
            { plugin: Option.none(), stream: Option.some(stream) },
            handler,
            `No plugin declares ${stream}`,
          ),
        ),
      onSome: (plugin) => runningSource(plugin.name, handler, Option.some(stream)),
    });

  const runningSource = (
    plugin: PluginName,
    handler: SourceHandler,
    stream: Option.Option<StreamName> = Option.none(),
  ) =>
    Option.match(
      Option.flatMap(runningPlugin(plugin), ({ source }) => source),
      {
        onNone: () =>
          Effect.fail(
            unavailable(
              { plugin: Option.some(plugin), stream },
              handler,
              `The ${plugin} plugin isn't running`,
            ),
          ),
        onSome: (source) => Effect.succeed({ plugin, source }),
      },
    );

  const refresh = Effect.fn("TriggerSources.refresh")(function* (
    plugin: PluginName,
    hint: RefreshHint,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin, hint: hint._tag, repository: hint.repository });
    const { source } = yield* runningSource(plugin, "refresh");
    yield* status.refreshed(plugin, hint.repository);
    yield* supervised(plugin, "refresh", source.refresh(hint));
  });

  const refreshStream = Effect.fn("TriggerSources.refreshStream")(function* (
    stream: StreamName,
    hint: RefreshHint,
  ) {
    const plugin = yield* Effect.fromOption(registry.owner(stream)).pipe(
      Effect.mapError(() =>
        unavailable(
          { plugin: Option.none(), stream: Option.some(stream) },
          "refresh",
          `No plugin declares ${stream}`,
        ),
      ),
    );
    yield* refresh(plugin.name, hint);
  });

  const delivered = Effect.fn("TriggerSources.delivered")(function* (
    plugin: PluginName,
    delivery: WebhookDelivery,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin, bytes: delivery.body.length });
    const { source } = yield* runningSource(plugin, "delivered");
    const deliver = yield* Effect.fromOption(source.delivered).pipe(
      Effect.mapError(() =>
        unavailable(
          { plugin: Option.some(plugin), stream: Option.none() },
          "delivered",
          `${plugin} has no delivered handler`,
        ),
      ),
    );
    yield* supervised(
      plugin,
      "delivered",
      deliver(delivery),
      (error) => error._tag === "DeliveryRefused",
      DELIVERY_TIMEOUT,
    );
  });

  const current = Effect.fn("TriggerSources.current")(function* (item: ObservedItem) {
    yield* Effect.annotateCurrentSpan({ stream: item.stream, item: item.item });
    const { plugin, source } = yield* sourceOf(item.stream, "current");
    const read = yield* Effect.fromOption(source.current).pipe(
      Effect.mapError(() =>
        unavailable(
          { plugin: Option.some(plugin), stream: Option.some(item.stream) },
          "current",
          `${plugin} has no current handler`,
        ),
      ),
    );
    return yield* supervised(plugin, "current", read(item));
  });

  const labels = (
    stream: StreamName,
    payload: Schema.Json,
  ): Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError | SourceHandlerError> =>
    Effect.gen(function* () {
      const { plugin, source } = yield* sourceOf(stream, "labels");
      const read = yield* Effect.fromOption(source.labels).pipe(
        Effect.mapError(() =>
          unavailable(
            { plugin: Option.some(plugin), stream: Option.some(stream) },
            "labels",
            `${plugin} has no labels handler`,
          ),
        ),
      );
      return yield* supervised(
        plugin,
        "labels",
        read(stream, payload),
        (error) => error._tag === "InvalidItemLabelsError",
      );
    });

  /** The approval notes of `plugin`'s source; a handler that throws forces approval. */
  const approvalNotes = (
    plugin: PluginName,
    loop: SubscribedLoop,
    policy: Source,
    payload: Schema.Json,
  ): ApprovalNotes => {
    const approval = Option.flatMap(
      Option.flatMap(runningPlugin(plugin), ({ source }) => source),
      ({ approval: handler }) => handler,
    );
    if (Option.isNone(approval)) return noApprovalNotes(policy);
    const answered = trackApproval(
      plugin,
      Result.try(() => approval.value(loop, policy, payload)),
    );
    if (Result.isSuccess(answered)) return answered.success;
    const reason = answered.failure;
    return {
      required: Option.some(`The approval handler of the ${plugin} plugin failed: ${reason}`),
      notes: [],
    };
  };

  const approval = (loop: SubscribedLoop, policy: Source, payload: Schema.Json): ApprovalNotes =>
    Option.match(registry.owner(loop.stream), {
      onNone: () => noApprovalNotes(policy),
      onSome: ({ name: plugin }) => {
        if (Option.isNone(runningPlugin(plugin))) {
          return {
            required: Option.some(
              `The approval handler of the ${plugin} plugin can't be called: the plugin isn't running`,
            ),
            notes: [],
          };
        }
        return approvalNotes(plugin, loop, policy, payload);
      },
    });

  const handlers = (plugin: PluginName): SourceHandlers => {
    const source = Option.flatMap(runningPlugin(plugin), (value) => value.source);
    return {
      labels: Option.map(
        Option.flatMap(source, (value) => value.labels),
        () => (stream: StreamName, payload: Schema.Json) =>
          labels(stream, payload).pipe(
            Effect.catchTag("SourceHandlerError", (error) =>
              Effect.fail(InvalidItemLabelsError.make({ message: error.message })),
            ),
          ),
      ),
      approval: Option.map(
        Option.flatMap(source, (value) => value.approval),
        () => (loop: SubscribedLoop, policy: Source, payload: Schema.Json) =>
          approvalNotes(plugin, loop, policy, payload),
      ),
    };
  };

  const owner = (stream: StreamName) => Option.map(registry.owner(stream), ({ name }) => name);

  // This fiber reports and clears failures from synchronous handlers.
  yield* Queue.take(handlerOutcomes).pipe(
    Effect.flatMap((outcome) =>
      outcome._tag === "Failed"
        ? reportHandlerFailure(outcome)
        : Effect.logInfo("A plugin's handler answered again; its failure is cleared", {
            plugin: outcome.plugin,
            handler: outcome.handler,
          }).pipe(Effect.andThen(failures.clear(outcome.plugin, [handlerKey(outcome.handler)]))),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const attach = (handlers: RunningPlugin) =>
    Effect.acquireRelease(
      SubscriptionRef.update(running, (current) =>
        new Map(current).set(handlers.plugin.name, handlers),
      ),
      () =>
        SubscriptionRef.update(running, (current) => {
          const next = new Map(current);
          next.delete(handlers.plugin.name);
          return next;
        }),
    ).pipe(Effect.asVoid);

  return Context.make(
    TriggerSources,
    TriggerSources.of({
      owner,
      refresh,
      refreshStream,
      delivered,
      current,
      describe: describeWith(handlerOutcomes, (source) =>
        Option.flatMap(runningPlugin(source), (plugin) => plugin.source),
      ),
      labels,
      approval,
      handlers,
      takesDeliveries: (plugin) =>
        Effect.sync(() =>
          Option.map(runningPlugin(plugin), ({ source }) =>
            Option.exists(source, ({ delivered: deliver }) => Option.isSome(deliver)),
          ),
        ),
      attached: Effect.map(SubscriptionRef.get(running), runningNames),
      attachedChanges: Stream.map(SubscriptionRef.changes(running), runningNames),
    }),
  ).pipe(
    Context.add(
      RunningSources,
      RunningSources.of({
        attach,
        running: runningPlugin,
        settled,
        effect: Effect.fn("PluginSupervisor.effect")(function* <A>(
          name: EffectName,
          call: (handler: EffectHandler) => Effect.Effect<A, EffectRefusedError>,
        ) {
          const owner = PluginName.make(name.split(".")[0] ?? "");
          const ready = starts.get(owner);
          if (ready !== undefined)
            yield* Deferred.await(ready).pipe(Effect.timeoutOption("60 seconds"));
          const handler = Option.getOrUndefined(runningPlugin(owner))?.effects?.get(name);
          if (handler === undefined)
            return yield* EffectRefusedError.make({ message: `The ${owner} plugin isn't running` });
          return yield* supervised(
            owner,
            "effect",
            Effect.suspend(() => call(handler)),
            Schema.is(EffectRefusedError),
            Duration.seconds(45),
          ).pipe(Effect.mapError((error) => EffectRefusedError.make({ message: error.message })));
        }),
      }),
    ),
  );
});

const makeSupervisor = Effect.gen(function* () {
  const registry = yield* PluginRegistry;
  const { entries } = yield* HostServices;
  const settingsSource = yield* PluginSettingsSource;
  const cursors = yield* CursorStore;
  const failures = yield* SourceFailures;
  const status = yield* SourceStatus;
  const http = yield* HttpClient.HttpClient;
  const intakes = yield* TriggerIntakes;
  const instances = yield* CurrentInstance;
  const loops = yield* LoopControl;
  const sources = yield* TriggerSources;
  const checks = yield* PluginSettingsChecks;
  const preflights = yield* preflightSupervision;
  const { attach, running: runningPlugin, settled } = yield* RunningSources;

  /** What the core gives `plugin`'s source: its subscriptions and its intake. */
  const sourceContext = (plugin: AnyPlugin, source: TriggerSource) =>
    openSourceContext({ intakes, instances, loops, status }, plugin.name, source.streams, () =>
      sources.handlers(plugin.name),
    );

  /** Builds `plugin`'s layer in `scope`, lending it the optional host services it lists. */
  const build = <Settings>(
    plugin: AnyPlugin,
    scope: Scope.Scope,
    settings: Settings,
    secrets: ReadonlyMap<string, Redacted.Redacted>,
  ) => {
    const listed = new Set<string>(plugin.uses);
    const unlisted = entries.filter(({ name }) => !listed.has(name));
    const lent = entries
      .filter(({ name }) => listed.has(name))
      .reduce<Context.Context<never>>(
        (context, entry) => Context.merge(context, entry.context),
        hostContext(plugin, settings, secrets, { cursors, failures, http }),
      );
    // The plugin's layer reads its requirements from `lent` only, beside the runtime's references:
    // no service of the core reaches it.
    // SAFETY: the context below provides the host services of every plugin and the optional
    // services that this plugin lists, which are all that `definePlugin` lets its layer require.
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off
    const layer = plugin.layer as Layer.Layer<PluginHandlers, PluginError>;
    return Layer.buildWithScope(layer, scope).pipe(
      Effect.updateContext((ambient: Context.Context<never>) =>
        Context.merge(runtimeReferences(ambient), lent),
      ),
      Effect.exit,
      Effect.map((exit) => ({ exit, unlisted })),
    );
  };

  /**
   * Completes once the entry of `plugin`, its settings or its secrets' variables, differs from
   * `current`. Never completes when the settings source ends, so that the plugin keeps the
   * settings it has.
   */
  const settingsChange = (plugin: AnyPlugin, current: ConfiguredPlugin) =>
    settingsSource.changes(plugin.name).pipe(
      Stream.filter((next) => jsonKey(next) !== jsonKey(current)),
      Stream.runHead,
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.logWarning(
              "The plugin's settings source ended; the plugin keeps its current settings",
              { plugin: plugin.name },
            ).pipe(Effect.andThen(Effect.never)),
          onSome: () => Effect.void,
        }),
      ),
    );

  /**
   * Checks `plugin`'s settings, then builds and runs it until it stops, and returns why it
   * stopped. A check without a result doesn't keep the plugin from starting: its entry was
   * accepted when it was stored. `shown` holds the keys of the failures of the problems that the
   * last check found, which a check without problems clears.
   */
  const start = (
    plugin: AnyPlugin,
    shown: Ref.Ref<ReadonlyArray<string>>,
  ): Effect.Effect<Stopped, never, Scope.Scope> =>
    Effect.gen(function* () {
      const entry = yield* settingsSource.settings(plugin.name);
      const settings = yield* Effect.exit(Schema.decodeEffect(plugin.settings)(entry.settings));
      if (Exit.isFailure(settings)) {
        return {
          _tag: "Failed",
          reason: `its settings don't decode: ${reasonOf(settings.cause)}`,
        } as const;
      }
      const { config } = yield* instances.get;
      const secrets = yield* secretValues(plugin.name, entry.secrets);
      const checked = yield* checks.run(plugin, { settings: entry.settings, secrets, config });
      if (checked._tag === "Checked" && checked.problems.length > 0) {
        return { _tag: "Unsettled", problems: checked.problems, entry } as const;
      }
      const cleared = yield* Ref.getAndSet(shown, []);
      yield* failures.clear(plugin.name, cleared);
      const scope = yield* Effect.scope;
      const { exit, unlisted } = yield* build(plugin, scope, settings.value, secrets);
      if (Exit.isFailure(exit)) {
        return Option.match(undeclaredService(exit.cause, unlisted), {
          onNone: (): Stopped => ({ _tag: "Failed", reason: reasonOf(exit.cause) }),
          onSome: ({ name }): Stopped => ({ _tag: "Undeclared", service: name }),
        });
      }
      const source = Context.get(exit.value, Sources).source;
      const operations = Context.get(exit.value, Operations).handlers;
      const effects = Context.get(exit.value, EffectHandlers);
      for (const spec of plugin.effects ?? []) {
        const handler = effects.get(spec.name);
        if (handler === undefined || Option.isSome(handler.revert) !== spec.revertible)
          return {
            _tag: "Refused",
            reason: `Missing handler or inconsistent revert for ${spec.name}`,
          } as const;
      }
      for (const name of effects.keys())
        if (!(plugin.effects ?? []).some((spec) => spec.name === name))
          return { _tag: "Refused", reason: `Undeclared effect ${name}` } as const;
      const unserved = Option.orElse(unservedStreams(plugin, source), () =>
        unservedOperations(plugin, operations),
      );
      if (Option.isSome(unserved)) return { _tag: "Refused", reason: unserved.value } as const;
      const preflight = Context.get(exit.value, Preflight).check;
      if (Option.isSome(preflight)) {
        const failed = yield* preflights.atStart(plugin, entry, preflight.value);
        if (Option.isSome(failed)) return failed.value;
      }
      const preflightFailed = yield* preflights.whileRunning(plugin, entry);
      yield* attach({ plugin, source, operations, preflight, effects });
      yield* settled(plugin.name);
      yield* failures.clear(plugin.name, [STOPPED_KEY]);
      yield* Effect.logInfo("Plugin started", {
        plugin: plugin.name,
        streams: plugin.streams.map(({ name }) => name),
        source: Option.isSome(source),
      });
      // A plugin reads its settings when its layer is built, so a change starts it again.
      const resettled = Effect.raceFirst(
        settingsChange(plugin, entry).pipe(Effect.as<Stopped>({ _tag: "Resettled" })),
        preflightFailed,
      );
      if (Option.isNone(source)) return yield* resettled;
      const context = yield* sourceContext(plugin, source.value);
      const running = Effect.exit(source.value.run(context)).pipe(
        Effect.map((stopped): Stopped => ({
          _tag: "Failed",
          reason: Exit.isFailure(stopped) ? reasonOf(stopped.cause) : "its source returned",
        })),
      );
      return yield* Effect.raceFirst(running, resettled);
    });

  /** Reports why `plugin` isn't started, and keeps it stopped. */
  const keepRefused = Effect.fn("PluginSupervisor.refuse")(function* (
    plugin: AnyPlugin,
    stopped: Extract<Stopped, { readonly _tag: "Refused" | "Undeclared" }>,
  ) {
    const failure =
      stopped._tag === "Undeclared"
        ? yield* coreFailure(
            pluginServiceUndeclared,
            { plugin: plugin.name, service: stopped.service },
            { key: REFUSED_KEY },
          )
        : yield* coreFailure(
            pluginRefused,
            { plugin: plugin.name, reason: stopped.reason },
            { key: REFUSED_KEY },
          );
    yield* Effect.logError("Plugin not started; it stays stopped until the server restarts", {
      plugin: plugin.name,
      message: failure.message,
    });
    // The plugin reports no failure of its own until the server restarts, so its list is empty.
    yield* failures.replace(plugin.name, []);
    yield* failures.report(plugin.name, failure);
  });

  /**
   * Shows each problem of `unsettled` as a failure of `plugin`, in place of those whose keys
   * `shown` holds, and waits until the plugin's settings differ from those the check found the
   * problems in.
   */
  const awaitSettled = Effect.fn("PluginSupervisor.awaitSettled")(function* (
    plugin: AnyPlugin,
    unsettled: Extract<Stopped, { readonly _tag: "Unsettled" }>,
    shown: Ref.Ref<ReadonlyArray<string>>,
  ) {
    const reported = unsettled.problems.map(({ path, code, data, title, message }): SourceFailure =>
      SourceFailure.make({
        key: settingsKey(path),
        code,
        data,
        severity: "error",
        title,
        message,
        repository: Option.none(),
        loop: Option.none(),
        repairs: [],
        cause: Option.none(),
      }),
    );
    const keys = reported.map(({ key }) => key);
    const previous = yield* Ref.getAndSet(shown, keys);
    yield* failures.clear(
      plugin.name,
      previous.filter((key) => !keys.includes(key)),
    );
    yield* Effect.forEach(reported, (failure) => failures.report(plugin.name, failure), {
      discard: true,
    });
    yield* Effect.logWarning(
      "Plugin not started: its settings check found problems; it starts once its settings change",
      { plugin: plugin.name, problems: keys },
    );
    yield* settingsChange(plugin, unsettled.entry);
    yield* Effect.logInfo("The plugin's settings changed; the supervisor checks them again", {
      plugin: plugin.name,
    });
  });

  /**
   * Starts `plugin` and starts it again each time it stops, after a delay that doubles from one
   * second up to five minutes and returns to one second once the plugin has run for five minutes.
   * A plugin whose settings check finds problems starts again once its settings change.
   */
  const supervise = (plugin: AnyPlugin): Effect.Effect<never> =>
    Effect.gen(function* () {
      let delay = FIRST_RESTART;
      const shown = yield* Ref.make<ReadonlyArray<string>>([]);
      while (true) {
        const startedAt = yield* Clock.currentTimeMillis;
        const stopped = yield* Effect.scoped(start(plugin, shown));
        yield* settled(plugin.name);
        if (stopped._tag === "Unsettled") {
          yield* awaitSettled(plugin, stopped, shown);
          delay = FIRST_RESTART;
          continue;
        }
        if (stopped._tag === "Resettled") {
          yield* Effect.logInfo("The plugin's settings changed; the supervisor starts it again", {
            plugin: plugin.name,
          });
          continue;
        }
        if (stopped._tag !== "Failed" && stopped._tag !== "PreflightFailed") {
          yield* keepRefused(plugin, stopped);
          return yield* Effect.never;
        }
        const ranFor = (yield* Clock.currentTimeMillis) - startedAt;
        if (ranFor >= STABLE_RUN) delay = FIRST_RESTART;
        if (stopped._tag === "PreflightFailed") {
          // A change of the plugin's entry, such as a fixed secret, retries at once.
          yield* preflights.awaitRetry(
            plugin,
            stopped,
            delay,
            settingsChange(plugin, stopped.entry),
          );
          delay = Math.min(delay * 2, LONGEST_RESTART);
          continue;
        }
        const failure = yield* coreFailure(
          pluginFailed,
          { plugin: plugin.name, reason: stopped.reason, retrySeconds: Math.round(delay / 1_000) },
          { key: STOPPED_KEY },
        );
        yield* failures.report(plugin.name, failure);
        yield* Effect.logError("Plugin stopped; the supervisor starts it again after a delay", {
          plugin: plugin.name,
          reason: stopped.reason,
          ranForMs: ranFor,
          delayMs: delay,
        });
        yield* Effect.sleep(Duration.millis(delay));
        delay = Math.min(delay * 2, LONGEST_RESTART);
      }
    }).pipe(Effect.annotateLogs({ plugin: plugin.name }));

  const run: Effect.Effect<never> = Effect.gen(function* () {
    yield* Effect.logInfo("Supervising plugins", {
      plugins: registry.plugins.map(({ name }) => name),
    });
    return yield* Effect.forEach(registry.plugins, supervise, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.andThen(Effect.never));
  });

  const preflight = (name: PluginName) => preflights.onDemand(name, runningPlugin(name));

  return PluginSupervisor.of({ run, preflight });
});

/**
 * Calls the handlers of the running plugins' sources. Each call into a handler has a time limit
 * and a captured exit: a handler that times out, fails, or dies is a failure of its plugin, and the
 * caller gets a `SourceHandlerError`.
 */
export class TriggerSources extends Context.Service<
  TriggerSources,
  SourceDescriptions & {
    /** The plugin that declares `stream`. */
    readonly owner: (stream: StreamName) => Option.Option<PluginName>;
    /**
     * Asks `plugin`'s source to re-read `hint` now, and records the time. Fails with a
     * `SourceHandlerError` when the plugin isn't running or its `refresh` gives no answer within
     * five seconds.
     */
    readonly refresh: (
      plugin: PluginName,
      hint: RefreshHint,
    ) => Effect.Effect<void, SourceHandlerError>;
    /** Asks the source of the plugin that declares `stream` to re-read `hint`, as `refresh` does. */
    readonly refreshStream: (
      stream: StreamName,
      hint: RefreshHint,
    ) => Effect.Effect<void, SourceHandlerError>;
    /**
     * Hands a verified webhook delivery to `plugin`'s source. Fails with `DeliveryRefused` when
     * the source refuses it, and with a `SourceHandlerError` when the plugin isn't running, its
     * source has no `delivered` handler, or the handler gives no answer within two seconds.
     */
    readonly delivered: (
      plugin: PluginName,
      delivery: WebhookDelivery,
    ) => Effect.Effect<void, DeliveryRefused | SourceHandlerError>;
    /** Reads an item's current state from the source of its stream, within five seconds. */
    readonly current: (item: ObservedItem) => Effect.Effect<CurrentItem, SourceHandlerError>;
    /** Reads an item's labels with the `labels` handler of the source of `stream`. */
    readonly labels: (
      stream: StreamName,
      payload: Schema.Json,
    ) => Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError | SourceHandlerError>;
    /**
     * The notes that the source of `loop`'s stream adds to an approval `policy` for an item
     * `payload`. None when no plugin declares the stream or its source has no `approval` handler;
     * a handler that throws, or a plugin that isn't running, requires approval.
     */
    readonly approval: (
      loop: SubscribedLoop,
      policy: Source,
      payload: Schema.Json,
    ) => ApprovalNotes;
    /** The `labels` and `approval` handlers of `plugin`'s running source, for its intake. */
    readonly handlers: (plugin: PluginName) => SourceHandlers;
    /**
     * Whether `plugin`'s running source has a `delivered` handler, so that a webhook route can
     * refuse a delivery before it reads the body. `None` while the plugin isn't running.
     */
    readonly takesDeliveries: (plugin: PluginName) => Effect.Effect<Option.Option<boolean>>;
    /** The plugins whose sources are attached. */
    readonly attached: Effect.Effect<ReadonlySet<PluginName>>;
    /** The plugins whose sources are attached now, then after each attach or detach. */
    readonly attachedChanges: Stream.Stream<ReadonlySet<PluginName>>;
  }
>()("@usine/orchestrator/plugins/supervisor/TriggerSources") {
  /**
   * Provides the handlers of the sources that `PluginSupervisor` runs, and `RunningSources`, where
   * the supervisor attaches them. It needs no engine service, so the engine's trigger recheck can
   * read sources that the supervisor, which needs the engine, starts later.
   */
  static readonly layer: Layer.Layer<
    TriggerSources | RunningSources,
    never,
    PluginRegistry | SourceFailures | SourceStatus
  > = Layer.effectContext(makeSources);

  /** Calls no source: every call fails as `unavailable`. */
  static readonly empty: Layer.Layer<TriggerSources> = Layer.succeed(TriggerSources, {
    describe: () => Option.none(),
    owner: () => Option.none(),
    refresh: (plugin) =>
      Effect.fail(
        unavailable(
          { plugin: Option.some(plugin), stream: Option.none() },
          "refresh",
          "No plugin runs",
        ),
      ),
    refreshStream: (stream) =>
      Effect.fail(
        unavailable(
          { plugin: Option.none(), stream: Option.some(stream) },
          "refresh",
          "No plugin runs",
        ),
      ),
    delivered: (plugin) =>
      Effect.fail(
        unavailable(
          { plugin: Option.some(plugin), stream: Option.none() },
          "delivered",
          "No plugin runs",
        ),
      ),
    current: (item) =>
      Effect.fail(
        unavailable(
          { plugin: Option.none(), stream: Option.some(item.stream) },
          "current",
          "No plugin runs",
        ),
      ),
    labels: (stream) =>
      Effect.fail(
        unavailable(
          { plugin: Option.none(), stream: Option.some(stream) },
          "labels",
          "No plugin runs",
        ),
      ),
    approval: (_loop, policy) => noApprovalNotes(policy),
    handlers: () => ({ labels: Option.none(), approval: Option.none() }),
    takesDeliveries: () => Effect.succeedNone,
    attached: Effect.succeed(new Set<PluginName>()),
    attachedChanges: Stream.make(new Set<PluginName>()),
  });
}

/**
 * Where the supervisor attaches the handlers of each plugin it starts, for `TriggerSources` and
 * `PluginOperations` to call while the plugin runs.
 */
export class RunningSources extends Context.Service<
  RunningSources,
  {
    /** Attaches a plugin's handlers until the current scope closes. */
    readonly attach: (handlers: RunningPlugin) => Effect.Effect<void, never, Scope.Scope>;
    /** The handlers of `plugin`, while it runs. */
    readonly settled: (name: PluginName) => Effect.Effect<void>;
    readonly effect: <A>(
      name: EffectName,
      call: (handler: EffectHandler) => Effect.Effect<A, EffectRefusedError>,
    ) => Effect.Effect<A, EffectRefusedError>;
    readonly running: (plugin: PluginName) => Option.Option<RunningPlugin>;
  }
>()("@usine/orchestrator/plugins/supervisor/RunningSources") {}

/** Builds and runs each registered plugin, each in its own scope and fiber. */
export class PluginSupervisor extends Context.Service<
  PluginSupervisor,
  {
    /**
     * Runs every registered plugin until interrupted. A plugin whose layer doesn't build or whose
     * source stops is reported and started again after a delay; the others keep running.
     */
    readonly run: Effect.Effect<never>;
    /**
     * Runs the preflight of the running plugin `name` now, and returns its result; `None` for a
     * plugin without a preflight. A `Failed` result stops the plugin until its retry. For a plugin
     * that isn't running, ends the wait before its next start and returns the result of the
     * preflight that this start runs, or its last preflight.
     */
    readonly preflight: (name: PluginName) => Effect.Effect<Option.Option<PreflightResult>>;
  }
>()("@usine/orchestrator/plugins/supervisor/PluginSupervisor") {
  /**
   * Provides the supervisor, which attaches each source it starts to `TriggerSources`, and the
   * plugins' preflights, whose last results it records.
   */
  static readonly layer = Layer.effect(PluginSupervisor, makeSupervisor).pipe(
    Layer.provideMerge(PluginPreflights.layer),
  );
}
