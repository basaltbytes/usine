import { type AccessDenied, InstanceScope, requirePermission } from "@usine/core/access";
import {
  MessageCode,
  type MessageEntry,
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
  operationInvalidParameters,
  operationNotRunning,
  operationRepositoryUnknown,
  operationUnknown,
  pluginHandlerFailed,
} from "../core-messages.ts";
import { PluginRegistry } from "../registry.ts";
import { SourceFailures } from "../source/failures.ts";
import { RunningSources } from "../supervisor.ts";

/** How long an operation's handler may take. */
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
   * Checks the caller's right on the object that the parameters name; required, and called
   * before the parameters are decoded, for an operation whose scope is `target`.
   */
  readonly authorize: Option.Option<
    (parameters: Schema.JsonObject) => Effect.Effect<void, AccessDenied | OperationCallRefused>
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

  const register = Effect.fn("PluginOperations.register")(function* (
    namespace: typeof CORE_OPERATIONS,
    descriptors: ReadonlyArray<OperationDescriptor>,
    handlers: ReadonlyMap<OperationName, CoreOperationHandler>,
    messages: ReadonlyArray<MessageEntry>,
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
      if (label !== name || !messages.some(({ code }) => code === label)) {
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
      added.set(name, { descriptor, owner: { _tag: "Core", handler }, messages });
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

  /**
   * Checks the caller's right on the operation's scope, before any plugin code runs, and returns
   * the repository it names.
   */
  const authorize = Effect.fn("PluginOperations.authorize")(function* (
    declared: Declared,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
  ) {
    const { name, permission, scope } = declared.descriptor;
    if (scope === "instance") {
      yield* requirePermission(permission, InstanceScope.make());
      return Option.none<RepositoryName>();
    }
    if (scope === "target") {
      if (declared.owner._tag === "Core" && Option.isSome(declared.owner.handler.authorize)) {
        yield* declared.owner.handler.authorize.value(parameters);
      }
      return Option.none<RepositoryName>();
    }
    const instance = yield* instances.get;
    const registered = Option.flatMap(repository, (named) =>
      Option.fromUndefinedOr(
        instance.config.repos.find(
          (repo) => canonicalRepositoryName(repo.name) === canonicalRepositoryName(named),
        ),
      ),
    );
    if (Option.isNone(registered)) {
      return yield* refused(operationRepositoryUnknown, name, {
        operation: name,
        repository: Option.getOrElse(repository, () => "none"),
      });
    }
    yield* requirePermission(permission, repositoryScope(instance, registered.value.name));
    return Option.some(registered.value.name);
  });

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
    const named = yield* authorize(declared, parameters, repository);
    const decoded = yield* Schema.decodeEffect(declared.descriptor.parameters)(parameters).pipe(
      Effect.catchTag("SchemaError", (error) =>
        refused(operationInvalidParameters, name, { operation: name, reason: error.message }),
      ),
    );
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
    const exit = yield* Effect.exit(answerWithin(handler.value.run(request), OPERATION_TIMEOUT));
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
    const message = yield* rendered(declared.messages, refusal.value).pipe(
      Effect.catch((reason) => failed(declared, reason)),
    );
    if (owner._tag === "Plugin") yield* failures.clear(owner.plugin, [failureKey(name)]);
    return yield* OperationCallRefused.make({
      operation: name,
      code: refusal.value.code,
      data: refusal.value.data,
      message,
    });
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

  return PluginOperations.of({ register, descriptors, call });
});

/**
 * The operations of the loaded plugins and of the core, which the server runs at the request of
 * a signed-in person after it checked the caller's right.
 */
export class PluginOperations extends Context.Service<
  PluginOperations,
  {
    /**
     * Registers the core's operations under `usine`, with their handlers and the catalog of their
     * labels and codes. Fails when a name doesn't start with `usine.` or is taken, its label
     * isn't the catalog entry of its name, it has no handler, or a `target` handler doesn't
     * authorize.
     */
    readonly register: (
      namespace: typeof CORE_OPERATIONS,
      descriptors: ReadonlyArray<OperationDescriptor>,
      handlers: ReadonlyMap<OperationName, CoreOperationHandler>,
      messages: ReadonlyArray<MessageEntry>,
    ) => Effect.Effect<void, OperationRegistrationError>;
    /** The descriptors of the loaded plugins' operations, then of the core's. */
    readonly descriptors: Effect.Effect<ReadonlyArray<OperationDescriptor>>;
    /**
     * Calls the operation `name` for `caller`. It checks the caller's right on the operation's
     * scope before any plugin code runs, decodes `parameters` with the descriptor's schema, and
     * runs the handler for at most thirty seconds. Fails with `AccessDenied` for a caller without
     * the right, and with `OperationCallRefused` for an unknown operation, an unregistered
     * repository, parameters that don't decode, a plugin that isn't running
     * (`plugin.not_running`), a handler that refused, or a handler that gave no answer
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
