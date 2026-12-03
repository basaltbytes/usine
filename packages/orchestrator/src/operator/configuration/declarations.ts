import {
  AccessDenied,
  type AccessScope,
  permits,
  RequestPermissions,
  requirePermission,
} from "@usine/core/access";
import {
  type ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  loopKeyCandidates,
  resolveConfigurationEntityKey,
} from "@usine/config/configuration";
import type { LoopName } from "@usine/core/loop";
import type { WritePermission } from "@usine/core/permission-request";
import { Effect, Option, Schema } from "effect";
import { entityRequirement, loopScope } from "../access.ts";
import type { GrantStatement } from "../operations/declarations.ts";
import {
  CallRefusedError,
  type CallResolution,
  CallTargetNotFoundError,
  callTarget,
  findable,
  readable,
} from "../operations/resolution.ts";
import { ConfigurationEntityRequest } from "./model.ts";

/**
 * The input that decides the target of each configuration write: the operations of the operator
 * group that need `maintain`.
 */
export interface ConfigurationInputs {
  /** The loop that the draft names. */
  readonly checkLoop: LoopName;
  readonly replaceConfigurationEntity: ConfigurationEntityRequest;
  readonly deleteConfigurationEntity: ConfigurationEntityRequest;
  /** A supervisor turn can't request a lane map, so nothing decides its target. */
  readonly replaceProjectLanes: void;
  /** A supervisor turn can't request a revert, so nothing decides its target. */
  readonly revertConfigurationRevision: void;
}

export type ConfigurationOperation = keyof ConfigurationInputs;

/** A configuration write with its input. */
export type ConfigurationRequest<K extends ConfigurationOperation = ConfigurationOperation> = {
  [P in K]: { readonly operation: P; readonly input: ConfigurationInputs[P] };
}[K];

/** A configuration write's call as the configuration editor resolves it, without running it. */
export type ConfigurationResolution<K extends ConfigurationOperation = ConfigurationOperation> =
  CallResolution<ConfigurationRequest<K>>;

/** What a configuration write acts on, and the access that it needs. */
export interface ConfigurationTarget {
  /** The target in words, such as `loop alpha/review`. */
  readonly target: string;
  /** Where the editor checks the permission. */
  readonly scope: AccessScope;
  /** The permission that the editor checks on `scope` before it saves. */
  readonly permission: "maintain" | "admin";
  /**
   * The permission that a request of the write states. A maintainer can change only a project's
   * lanes, which the editor checks against the stored value when it saves. A request can't compare
   * the change with the stored value, so a project write states `admin`.
   */
  readonly requested: WritePermission;
}

/** The target of a check of a loop draft named `loop`. */
export const loopCheckTarget = (loop: LoopName): ConfigurationTarget => ({
  target: `loop ${loop}`,
  scope: loopScope(loop),
  permission: "maintain",
  requested: "maintain",
});

/**
 * Returns the target of a write of the entity `key`, whose short loop name is already resolved.
 * `None` for a project identifier that isn't a project ID, which no permission allows changing.
 */
const entityWriteTarget = (key: ConfigurationEntityKey): Option.Option<ConfigurationTarget> =>
  Option.map(entityRequirement(key, "maintain"), ({ permission, scope }) => ({
    target: `${key.kind} ${key.identifier}`,
    scope,
    permission,
    requested: key.kind === "project" ? "admin" : permission,
  }));

/** Checks the permission that a write of the entity `key` needs before the editor saves it. */
export const authorizeEntityWrite = (key: ConfigurationEntityKey) =>
  Option.match(entityWriteTarget(key), {
    onNone: () => Effect.fail(AccessDenied.make({ permission: "maintain" })),
    onSome: ({ permission, scope }) => requirePermission(permission, scope),
  });

/** A configuration write's target for a supervisor permission request, with the input as resolved. */
interface FoundConfigurationTarget<Input> {
  readonly found: ConfigurationTarget;
  readonly input: Input;
}

/**
 * The minimum permission of a configuration write, how a supervisor turn's request of it finds its
 * target in `entities`, the stored configuration, and whether a standing grant can cover its calls.
 * Fails with `CallRefusedError` when a turn can't request the write.
 */
interface ConfigurationDeclaration<Input> extends GrantStatement {
  readonly permission: "maintain";
  readonly resolve: (
    input: Input,
    entities: ReadonlyArray<ConfigurationEntity>,
  ) => Effect.Effect<FoundConfigurationTarget<Input>, CallTargetNotFoundError | CallRefusedError>;
}

const refuse = (message: string) => Effect.fail(CallRefusedError.make({ message }));

const refusedBindings =
  "Role bindings are member access, which a supervisor turn can't request. A member changes them in Configuration > Role bindings.";
const refusedLanes =
  "A lane map can declare labels, which needs admin access to the instance, so a supervisor turn can't request it. Replace the project entity and declare each label with replaceConfigurationEntity instead.";
const refusedRevert =
  "A revert can change any configuration entity, role bindings included, which a supervisor turn can't request. A member reverts a revision in Configuration > History.";

/**
 * Fails the call of a short loop name in `key` that names no single loop in `entities`. The
 * message is the editor's when the caller can read the scope of each loop that the name can name,
 * and the loop not found otherwise, so that it reveals no loop that the caller can't read.
 */
const ambiguousLoop = Effect.fnUntraced(function* (
  entities: ReadonlyArray<ConfigurationEntity>,
  key: ConfigurationEntityKey,
) {
  const grants = yield* RequestPermissions;
  const readable = loopKeyCandidates(entities, key).every(({ identifier }) =>
    permits(grants, "read", loopScope(identifier)),
  );
  yield* Effect.logInfo("Supervisor call refused: its loop name is ambiguous", {
    loop: key.identifier,
    readable,
  });
  return yield* CallTargetNotFoundError.make({
    message: readable
      ? `Loop ${key.identifier} is ambiguous. Use project/loop.`
      : "The loop of the call was not found.",
  });
});

const entityWrite: Omit<ConfigurationDeclaration<ConfigurationEntityRequest>, "grantable"> = {
  permission: "maintain",
  resolve: Effect.fnUntraced(function* (request, entities) {
    const key = Schema.decodeUnknownOption(ConfigurationEntityKey)(request);
    if (Option.isNone(key))
      return yield* refuse("Pass kind as a configuration entity kind, and identifier.");
    const { kind } = key.value;
    if (kind === "binding") return yield* refuse(refusedBindings);
    if (Option.isNone(entityWriteTarget(key.value)))
      return yield* refuse("Pass identifier as a project ID.");
    // A short loop name resolves in the stored configuration. The entity needn't exist, because a
    // replace also creates entities.
    const resolved = resolveConfigurationEntityKey(entities, key.value);
    if (Option.isNone(resolved)) return yield* ambiguousLoop(entities, key.value);
    const lookup = Effect.map(Effect.fromOption(entityWriteTarget(resolved.value)), (found) => ({
      found,
      input: ConfigurationEntityRequest.make({
        kind: resolved.value.kind,
        identifier: resolved.value.identifier,
      }),
    }));
    // As for a worker, the scope of an instance entity is not read.
    return yield* kind === "loop" || kind === "project"
      ? readable(kind, lookup, ({ found }) => found.scope)
      : findable(kind, lookup);
  }),
};

/** The declaration of each configuration write. */
type ConfigurationDeclarations = {
  readonly [K in ConfigurationOperation]: ConfigurationDeclaration<ConfigurationInputs[K]>;
};

export const configurationDeclarations: ConfigurationDeclarations = {
  checkLoop: {
    permission: "maintain",
    grantable: true,
    resolve: Effect.fnUntraced(function* (loop, entities) {
      const key = ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make(loop),
      });
      if (Option.isNone(resolveConfigurationEntityKey(entities, key)))
        return yield* ambiguousLoop(entities, key);
      return yield* readable(
        "loop",
        Effect.succeed({ found: loopCheckTarget(loop), input: loop }),
        ({ found }) => found.scope,
      );
    }),
  },
  replaceConfigurationEntity: { ...entityWrite, grantable: false },
  deleteConfigurationEntity: { ...entityWrite, grantable: false },
  replaceProjectLanes: {
    permission: "maintain",
    grantable: false,
    resolve: () => refuse(refusedLanes),
  },
  revertConfigurationRevision: {
    permission: "maintain",
    grantable: false,
    resolve: () => refuse(refusedRevert),
  },
};

/** Whether `name` is a configuration write. */
export const isConfigurationOperation = (name: string): name is ConfigurationOperation =>
  Object.hasOwn(configurationDeclarations, name);

/**
 * Resolves a supervisor turn's `request` against `entities`, the stored configuration, without
 * running it or checking its permission.
 */
export const resolveConfigurationRequest = <K extends ConfigurationOperation>(
  entities: ReadonlyArray<ConfigurationEntity>,
  request: ConfigurationRequest<K>,
): Effect.Effect<ConfigurationResolution<K>, CallTargetNotFoundError | CallRefusedError> => {
  const declaration = configurationDeclarations[request.operation];
  return Effect.map(declaration.resolve(request.input, entities), ({ found, input }) => ({
    target: callTarget(found.target),
    scope: found.scope,
    permission: found.requested,
    request: { operation: request.operation, input },
  }));
};
