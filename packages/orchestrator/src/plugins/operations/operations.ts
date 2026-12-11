import { catalogEntries } from "@usine/api/messages";
import {
  type AccessDenied,
  type AccessScope,
  InstanceScope,
  requirePermission,
} from "@usine/core/access";
import { jsonKey } from "@usine/core/json-key";
import {
  MessageCode,
  type MessageEntry,
  plainText,
  renderFromCatalog,
  renderMessage,
} from "@usine/core/message";
import { OperationName, type PluginName } from "@usine/core/plugin";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import type {
  OperationCall,
  OperationCaller,
  OperationDescriptor,
  OperationHandler,
  OperationOutcome,
  OperationRefusal,
} from "@usine/plugin/operation";
import {
  type Brand,
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Schema,
} from "effect";
import { CurrentInstance } from "../../current-instance/current-instance.ts";
import { repositoryScope } from "../../operator/access.ts";
import { answerWithin, reasonOf } from "../bound.ts";
import {
  coreFailure,
  operationFailed,
  operationInProgress,
  operationNotRunning,
  operationParametersInvalid,
  operationUnknown,
  pluginHandlerFailed,
} from "../core-messages.ts";
import { PluginRegistry } from "../registry.ts";
import { SourceFailures } from "../source/failures.ts";
import { RunningSources } from "../supervisor.ts";

/**
 * How long a plugin's operation handler may take. The core's operations have no bound, as their
 * typed endpoints have none.
 */
const OPERATION_TIMEOUT = Duration.seconds(30);

/** The name under which the core declares its own operations. */
export const CORE_OPERATIONS = "usine";

/** The key of the failure that an operation that gave no answer reports on its plugin. */
const failureKey = (operation: OperationName) => `supervisor:operation:${operation}`;

/** What an operation did, with the sentence built from its catalog entry. */
export interface OperationAnswer {
  readonly operation: OperationName;
  readonly code: MessageCode;
  readonly data: Schema.JsonObject;
  readonly message: string;
}

/**
 * An operation call that didn't run or that its handler refused: `code` is a code of the core's
 * catalog, such as `plugin.not_running`, or of the plugin's, and `message` its sentence.
 */
export class OperationCallRefused extends Schema.TaggedError<
  OperationCallRefused,
  Brand.Brand<"@usine/orchestrator/plugins/operations/operations/OperationCallRefused">
>()("OperationCallRefused", {
  operation: OperationName,
  code: MessageCode,
  data: Schema.JsonObject,
  message: Schema.String,
}) {}

/** An operation that a loaded plugin declares, with its label as its button shows it. */
export interface LoadedPluginOperation {
  readonly plugin: PluginName;
  readonly descriptor: OperationDescriptor;
  /** The plain text of the label that the plugin's catalog builds, or the operation's name. */
  readonly label: string;
}

/**
 * A call of a loaded plugin's operation that hasn't run: the operation, the scope on which its
 * permission is checked, and the registered repository that it runs on.
 */
export interface ResolvedOperationCall {
  readonly operation: LoadedPluginOperation;
  readonly scope: AccessScope;
  readonly repository: Option.Option<RepositoryName>;
}

/** Returns the operations that the loaded plugins of `operations` declare, by name. */
export const loadedOperations = (
  operations: Option.Option<Pick<PluginOperations["Service"], "loaded">>,
): ReadonlyMap<OperationName, LoadedPluginOperation> =>
  new Map(
    Option.match(operations, {
      onNone: () => [],
      onSome: ({ loaded }) => loaded.map((operation) => [operation.descriptor.name, operation]),
    }),
  );

/** Operations that the core registers, which the registry doesn't accept. */
export class OperationRegistrationError extends Schema.TaggedError<
  OperationRegistrationError,
  Brand.Brand<"@usine/orchestrator/plugins/operations/operations/OperationRegistrationError">
>()("OperationRegistrationError", {
  message: Schema.String,
}) {}

/** The handler of one of the core's operations. */
export interface CoreOperationHandler extends OperationHandler {
  /**
   * Checks the caller's right on the object that the decoded parameters of `call` name; required
   * for an operation whose scope is `target`, and called before `run`. Fails with `AccessDenied`,
   * or with the refusal that the operation's typed endpoint answers, such as a run that isn't
   * found.
   */
  readonly authorize: Option.Option<
    (call: OperationCall) => Effect.Effect<void, AccessDenied | OperationRefusal>
  >;
}

/** Who runs an operation: a loaded plugin, or the core with its handler. */
type Owner =
  | { readonly _tag: "Plugin"; readonly plugin: PluginName }
  | { readonly _tag: "Core"; readonly handler: CoreOperationHandler };

interface Declared {
  readonly descriptor: OperationDescriptor;
  readonly owner: Owner;
  /** The catalog of the descriptor's label and its handler's codes. */
  readonly messages: ReadonlyArray<MessageEntry>;
}

interface CoreOperations {
  readonly operations: ReadonlyMap<OperationName, Declared>;
}

/**
 * Logs the end of a call of `operation` by `caller`, with the code of its answer or refusal:
 * `AccessDenied` for a caller without the right.
 */
const logCall = (
  operation: OperationName,
  caller: OperationCaller,
  exit: Exit.Exit<OperationAnswer, OperationCallRefused | AccessDenied>,
) => {
  const logged = { operation, login: caller.login, token: Option.getOrNull(caller.token) };
  if (Exit.isSuccess(exit)) {
    return Effect.logInfo("Ran an operation", { ...logged, code: exit.value.code });
  }
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isNone(error)) {
    return Effect.logWarning("An operation call ended without an answer", {
      ...logged,
      reason: reasonOf(exit.cause),
    });
  }
  return error.value._tag === "AccessDenied"
    ? Effect.logInfo("Refused an operation call", {
        ...logged,
        code: error.value._tag,
        permission: error.value.permission,
      })
    : Effect.logInfo("Refused an operation call", { ...logged, code: error.value.code });
};

const make = Effect.gen(function* () {
  const registry = yield* PluginRegistry;
  const running = yield* RunningSources;
  const instances = yield* CurrentInstance;
  const failures = yield* SourceFailures;
  const core = yield* Ref.make<CoreOperations>({ operations: new Map() });
  /** The calls that run, each keyed by its operation, parameters, and repository. */
  const runningCalls = yield* Ref.make<ReadonlySet<string>>(new Set());

  const plugins = new Map<string, Declared>(
    registry.plugins.flatMap((plugin) =>
      plugin.operations.map(
        (descriptor) =>
          [
            descriptor.name,
            {
              descriptor,
              owner: { _tag: "Plugin", plugin: plugin.name },
              messages: plugin.messages,
            },
          ] as const,
      ),
    ),
  );

  const loaded = yield* Effect.forEach(
    registry.plugins.flatMap((plugin) =>
      plugin.operations.map((descriptor) => ({ plugin, descriptor })),
    ),
    ({ plugin, descriptor }) =>
      renderFromCatalog(plugin.messages, descriptor.label, {}).pipe(
        Effect.map(({ message }) => plainText(message)),
        Effect.catch((error) =>
          Effect.logWarning("An operation's label doesn't render; its name stands for it", {
            operation: descriptor.name,
            reason: error.message,
          }).pipe(Effect.as<string>(descriptor.name)),
        ),
        Effect.map((label): LoadedPluginOperation => ({ plugin: plugin.name, descriptor, label })),
      ),
  );

  const register = Effect.fn("PluginOperations.register")(function* (
    namespace: typeof CORE_OPERATIONS,
    descriptors: ReadonlyArray<OperationDescriptor>,
    handlers: ReadonlyMap<OperationName, CoreOperationHandler>,
  ) {
    yield* Effect.annotateCurrentSpan({ namespace, operations: descriptors.length });
    const refuse = (message: string) => OperationRegistrationError.make({ message });
    const { operations } = yield* Ref.get(core);
    const added = new Map(operations);
    for (const descriptor of descriptors) {
      const { name } = descriptor;
      if (!name.startsWith(`${namespace}.`)) {
        return yield* refuse(`The core's operation ${name} doesn't start with ${namespace}.`);
      }
      if (added.has(name)) return yield* refuse(`Two operations of the core are named ${name}`);
      const label: string = descriptor.label;
      if (label !== name || !catalogEntries.some(({ code }) => code === label)) {
        return yield* refuse(
          `The label of the core's operation ${name} is the core's catalog entry ${name}`,
        );
      }
      const handler = handlers.get(name);
      if (handler === undefined) {
        return yield* refuse(`The core's operation ${name} has no handler`);
      }
      if (descriptor.scope === "target" && Option.isNone(handler.authorize)) {
        return yield* refuse(
          `The core's operation ${name} has the scope target, so its handler authorizes it`,
        );
      }
      added.set(name, { descriptor, owner: { _tag: "Core", handler }, messages: catalogEntries });
    }
    yield* Ref.set(core, { operations: added });
    yield* Effect.logInfo("Registered the core's operations", {
      namespace,
      operations: descriptors.map(({ name }) => name),
    });
  });

  const descriptors = Effect.map(Ref.get(core), ({ operations }) => [
    ...[...plugins.values()].map(({ descriptor }) => descriptor),
    ...[...operations.values()].map(({ descriptor }) => descriptor),
  ]);

  const refused = <Data>(entry: MessageEntry<Data>, operation: OperationName, data: Data) =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encodeEffect(entry.data)(data);
      const rendered = yield* renderMessage(entry, encoded);
      return yield* OperationCallRefused.make({
        operation,
        code: entry.code,
        data: encoded,
        message: rendered.message,
      });
    }).pipe(Effect.catchTags({ SchemaError: Effect.die, MessageRenderError: Effect.die }));

  /** Renders `answer` from `messages`, or fails with why it can't. */
  const rendered = (messages: ReadonlyArray<MessageEntry>, answer: OperationOutcome) =>
    renderFromCatalog(messages, answer.code, answer.data).pipe(
      Effect.mapBoth({
        onSuccess: ({ message }) => message,
        onFailure: (error) => `its answer doesn't render from its catalog: ${error.message}`,
      }),
    );

  /** Reports the failure of an operation's handler, and refuses the call. */
  const failed = Effect.fn("PluginOperations.failed")(function* (
    declared: Declared,
    reason: string,
  ) {
    const operation = declared.descriptor.name;
    yield* Effect.logWarning("An operation gave no answer; the caller gets a refusal", {
      operation,
      reason,
    });
    if (declared.owner._tag === "Plugin") {
      const failure = yield* coreFailure(
        pluginHandlerFailed,
        { plugin: declared.owner.plugin, handler: operation, reason },
        { key: failureKey(operation) },
      );
      yield* failures.report(declared.owner.plugin, failure);
    }
    return yield* refused(operationFailed, operation, { operation });
  });

  /** Refuses the call of `declared` with `refusal`, rendered from the operation's catalog. */
  const refusedWith = (declared: Declared, refusal: OperationRefusal) =>
    rendered(declared.messages, refusal).pipe(
      Effect.catch((reason) => failed(declared, reason)),
      Effect.flatMap((message) =>
        OperationCallRefused.make({
          operation: declared.descriptor.name,
          code: refusal.code,
          data: refusal.data,
          message,
        }),
      ),
    );

  const invalid = (operation: OperationName, issues: string) =>
    refused(operationParametersInvalid, operation, { operation, issues });

  /**
   * Decodes `parameters` with the descriptor's schema, after it checks that the call names a
   * repository exactly when the operation's scope is a repository.
   */
  const decode = Effect.fn("PluginOperations.decode")(function* (
    declared: Declared,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
  ) {
    const { name, scope } = declared.descriptor;
    if (scope === "repository" && Option.isNone(repository)) {
      return yield* invalid(name, "it runs on a repository, and the call names none");
    }
    if (scope !== "repository" && Option.isSome(repository)) {
      return yield* invalid(
        name,
        `it doesn't run on a repository, and the call names ${repository.value}`,
      );
    }
    return yield* Schema.decodeEffect(declared.descriptor.parameters)(parameters).pipe(
      Effect.catchTag("SchemaError", (error) => invalid(name, error.message)),
    );
  });

  /**
   * Returns the registered repository that a call of `name` names, and the scope of its project,
   * or the instance for a repository outside the projects.
   */
  const registeredScope = Effect.fn("PluginOperations.registeredScope")(function* (
    name: OperationName,
    repository: Option.Option<RepositoryName>,
  ) {
    const instance = yield* instances.get;
    const registered = Option.flatMap(repository, (named) =>
      Option.fromUndefinedOr(
        instance.config.repos.find(
          (repo) => canonicalRepositoryName(repo.name) === canonicalRepositoryName(named),
        ),
      ),
    );
    if (Option.isNone(registered)) {
      return yield* invalid(
        name,
        `${Option.getOrElse(repository, () => "the repository")} isn't a registered repository`,
      );
    }
    return {
      repository: registered.value.name,
      scope: repositoryScope(instance, registered.value.name),
    };
  });

  /**
   * Checks the caller's right on the operation's scope, before any operation code runs, and
   * returns the registered repository that the call names.
   */
  const authorize = Effect.fn("PluginOperations.authorize")(function* (
    declared: Declared,
    call: OperationCall,
  ) {
    const { name, permission, scope } = declared.descriptor;
    if (scope === "instance") {
      yield* requirePermission(permission, InstanceScope.make());
      return Option.none<RepositoryName>();
    }
    if (scope === "target") {
      if (declared.owner._tag === "Core" && Option.isSome(declared.owner.handler.authorize)) {
        yield* declared.owner.handler.authorize
          .value(call)
          .pipe(Effect.catchTag("OperationRefusal", (refusal) => refusedWith(declared, refusal)));
      }
      return Option.none<RepositoryName>();
    }
    const { repository, scope: checked } = yield* registeredScope(name, call.repository);
    yield* requirePermission(permission, checked);
    return Option.some(repository);
  });

  const resolve = Effect.fn("PluginOperations.resolve")(function* (
    name: OperationName,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
  ) {
    yield* Effect.annotateCurrentSpan({ operation: name });
    const declared = plugins.get(name);
    const operation = loaded.find(({ descriptor }) => descriptor.name === name);
    if (declared === undefined || operation === undefined) {
      yield* Effect.logInfo("Resolved no operation call; no loaded plugin declares it", {
        operation: name,
      });
      return yield* refused(operationUnknown, name, { operation: name });
    }
    yield* decode(declared, parameters, repository);
    if (declared.descriptor.scope !== "repository") {
      return {
        operation,
        scope: InstanceScope.make(),
        repository: Option.none(),
      } satisfies ResolvedOperationCall;
    }
    const registered = yield* registeredScope(name, repository);
    return {
      operation,
      scope: registered.scope,
      repository: Option.some(registered.repository),
    } satisfies ResolvedOperationCall;
  });

  /**
   * Runs `effect`, the call whose key is `key`, unless a call with the same key runs: then it
   * refuses `operation` with `operation.in_progress` and runs nothing.
   */
  const alone = <A, E>(
    operation: OperationName,
    key: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | OperationCallRefused> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claimed = yield* Ref.modify(
          runningCalls,
          (keys): readonly [boolean, ReadonlySet<string>] =>
            keys.has(key) ? [false, keys] : [true, new Set([...keys, key])],
        );
        if (!claimed) {
          yield* Effect.logInfo("Refused an operation call; the same call runs", { operation });
          return yield* refused(operationInProgress, operation, { operation });
        }
        return yield* restore(effect).pipe(
          Effect.ensuring(
            Ref.update(runningCalls, (keys) => {
              const left = new Set(keys);
              left.delete(key);
              return left;
            }),
          ),
        );
      }),
    );

  /** Runs a call of `name`, without its log line. */
  const answer = Effect.fn("PluginOperations.answer")(function* (
    name: OperationName,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
    caller: OperationCaller,
  ) {
    const coreOperations = (yield* Ref.get(core)).operations;
    const declared = plugins.get(name) ?? coreOperations.get(name);
    if (declared === undefined) return yield* refused(operationUnknown, name, { operation: name });
    const decoded = yield* decode(declared, parameters, repository);
    const named = yield* authorize(declared, {
      operation: name,
      parameters: decoded,
      repository,
      caller,
    });
    const { owner } = declared;
    const handler =
      owner._tag === "Core"
        ? Option.some<OperationHandler>(owner.handler)
        : Option.flatMap(running.running(owner.plugin), ({ operations }) =>
            Option.fromUndefinedOr(operations.get(name)),
          );
    if (Option.isNone(handler)) {
      const plugin = owner._tag === "Plugin" ? owner.plugin : CORE_OPERATIONS;
      return yield* refused(operationNotRunning, name, { operation: name, plugin });
    }
    const request: OperationCall = {
      operation: name,
      parameters: decoded,
      repository: named,
      caller,
    };
    // The parameters as the schema encodes them, so that two calls whose JSON orders its keys
    // differently are the same call.
    const encoded = yield* Schema.encodeEffect(declared.descriptor.parameters)(decoded).pipe(
      Effect.orDie,
    );
    const key = jsonKey([name, encoded, Option.getOrNull(named)]);
    const run = handler.value.run(request);
    const exit = yield* alone(
      name,
      key,
      Effect.exit(
        owner._tag === "Core" ? Effect.asSome(run) : answerWithin(run, OPERATION_TIMEOUT),
      ),
    );
    if (Exit.isSuccess(exit)) {
      if (Option.isNone(exit.value)) {
        return yield* failed(
          declared,
          `it didn't answer within ${Duration.format(OPERATION_TIMEOUT)}`,
        );
      }
      const outcome = exit.value.value;
      const message = yield* rendered(declared.messages, outcome).pipe(
        Effect.catch((reason) => failed(declared, reason)),
      );
      if (owner._tag === "Plugin") yield* failures.clear(owner.plugin, [failureKey(name)]);
      return { operation: name, code: outcome.code, data: outcome.data, message };
    }
    const refusal = Cause.findErrorOption(exit.cause);
    if (Option.isNone(refusal)) return yield* failed(declared, reasonOf(exit.cause));
    if (owner._tag === "Plugin") yield* failures.clear(owner.plugin, [failureKey(name)]);
    return yield* refusedWith(declared, refusal.value);
  });

  const call = Effect.fn("PluginOperations.call")(function* (
    name: OperationName,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
    caller: OperationCaller,
  ) {
    yield* Effect.annotateCurrentSpan({ operation: name, login: caller.login });
    return yield* answer(name, parameters, repository, caller).pipe(
      Effect.onExit((exit) => logCall(name, caller, exit)),
    );
  });

  return PluginOperations.of({ register, descriptors, loaded, resolve, call });
});

/**
 * The operations of the loaded plugins and of the core, which the server runs at the request of
 * a signed-in person after it checked the caller's right.
 */
export class PluginOperations extends Context.Service<
  PluginOperations,
  {
    /**
     * Registers the core's operations under `usine`, with their handlers. Their labels and the
     * codes of their answers are entries of the core's catalog. Fails when a name doesn't start
     * with `usine.` or is taken, its label isn't the catalog entry of its name, it has no
     * handler, or a `target` handler doesn't authorize.
     */
    readonly register: (
      namespace: typeof CORE_OPERATIONS,
      descriptors: ReadonlyArray<OperationDescriptor>,
      handlers: ReadonlyMap<OperationName, CoreOperationHandler>,
    ) => Effect.Effect<void, OperationRegistrationError>;
    /** The descriptors of the loaded plugins' operations, then of the core's. */
    readonly descriptors: Effect.Effect<ReadonlyArray<OperationDescriptor>>;
    /** The operations of the loaded plugins, without the core's, each with its label. */
    readonly loaded: ReadonlyArray<LoadedPluginOperation>;
    /**
     * Resolves a call of the loaded plugin's operation `name` without running it or checking a
     * caller's right: it decodes `parameters`, and returns the scope on which the operation's
     * permission is checked, the project of the registered repository for an operation that runs
     * on a repository and the instance otherwise. Fails with `OperationCallRefused` for an
     * operation that no loaded plugin declares, such as the core's (`operation.unknown`), and for
     * parameters or a repository that a call would refuse (`operation.parameters_invalid`).
     */
    readonly resolve: (
      name: OperationName,
      parameters: Schema.JsonObject,
      repository: Option.Option<RepositoryName>,
    ) => Effect.Effect<ResolvedOperationCall, OperationCallRefused>;
    /**
     * Calls the operation `name` for `caller`. It decodes `parameters` with the descriptor's
     * schema, checks the caller's right on the operation's scope before any operation code runs,
     * and runs the handler for at most thirty seconds. One call of an operation with the same
     * parameters and repository runs at a time. Fails with `AccessDenied` for a caller without
     * the right, and with `OperationCallRefused` for an unknown operation (`operation.unknown`),
     * parameters that don't decode or a repository that the scope doesn't take or that isn't
     * registered (`operation.parameters_invalid`), a call while the same call runs
     * (`operation.in_progress`), a plugin that isn't running (`plugin.not_running`), a handler
     * that refused, with the handler's code, or a handler that gave no answer
     * (`plugin.operation_failed`), which is a failure of its plugin.
     */
    readonly call: (
      name: OperationName,
      parameters: Schema.JsonObject,
      repository: Option.Option<RepositoryName>,
      caller: OperationCaller,
    ) => Effect.Effect<OperationAnswer, OperationCallRefused | AccessDenied>;
  }
>()("@usine/orchestrator/plugins/operations/operations/PluginOperations") {
  static readonly layer: Layer.Layer<
    PluginOperations,
    never,
    PluginRegistry | RunningSources | CurrentInstance | SourceFailures
  > = Layer.effect(PluginOperations, make);
}
