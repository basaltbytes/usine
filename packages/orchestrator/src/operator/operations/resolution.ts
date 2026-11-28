import { type AccessDenied, type AccessScope, requirePermission } from "@usine/core/access";
import { CallTarget, type WritePermission } from "@usine/core/permission-request";
import { type Brand, Effect, Schema } from "effect";
import {
  type FoundTarget,
  type WriteInputs,
  type WriteOperation,
  type WriteRequest,
  type SameTargetErrors,
  type TargetErrors,
  type WriteLookups,
  type WriteTargets,
  writeDeclarations,
} from "./declarations.ts";

/** A supervisor turn's call names a target that doesn't exist or that the turn can't read. */
export class CallTargetNotFoundError extends Schema.TaggedError<
  CallTargetNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/operations/resolution/CallTargetNotFoundError">
>("@usine/orchestrator/CallTargetNotFoundError")("CallTargetNotFoundError", {
  /** The text that the supervisor reads, such as `The run of the call was not found.` */
  message: Schema.String,
}) {}

/** A write operation's call as the Operator resolves it, without running it. */
export interface WriteResolution<K extends WriteOperation = WriteOperation> {
  readonly target: CallTarget;
  readonly scope: AccessScope;
  readonly permission: WritePermission;
  /** The request with its input as resolved, such as a short loop name qualified with its project. */
  readonly request: WriteRequest<K>;
}

const readable = <A, E extends { readonly _tag: string }>(
  noun: string,
  lookup: Effect.Effect<A, E>,
  scopeOf: (found: A) => AccessScope,
) =>
  lookup.pipe(
    Effect.tap((found) => requirePermission("read", scopeOf(found))),
    Effect.tapError((error) =>
      Effect.logInfo("Supervisor call refused: its target can't be read", {
        target: noun,
        error: error._tag,
      }),
    ),
    Effect.mapError(() =>
      CallTargetNotFoundError.make({ message: `The ${noun} of the call was not found.` }),
    ),
  );

const itself = (scope: AccessScope) => scope;

/**
 * Returns `targets` for a supervisor permission request: each target is found only for a caller
 * who can read its scope, and a target that fails, or that the caller can't read, is not found.
 */
export const readableTargets = <E extends SameTargetErrors<{ readonly _tag: string }>>(
  targets: WriteTargets<E>,
): WriteTargets<SameTargetErrors<CallTargetNotFoundError>> => ({
  run: (runId) => readable("run", targets.run(runId), itself),
  repository: (repository) => readable("repository", targets.repository(repository), itself),
  loop: (loop) => readable("loop", targets.loop(loop), ({ scope }) => scope),
  cycleBudgetAsk: (askId) => readable("cycle budget ask", targets.cycleBudgetAsk(askId), itself),
});

/**
 * Resolves the target of `operation` with `input`, and checks the operation's permission on its
 * scope. Returns the target with the input as resolved.
 */
export const authorizeWrite = <K extends WriteOperation, E extends TargetErrors>(
  targets: WriteTargets<E>,
  operation: K,
  input: WriteInputs[K],
): Effect.Effect<FoundTarget<WriteInputs[K]>, E[WriteLookups[K]] | AccessDenied> => {
  const declaration = writeDeclarations[operation];
  return declaration
    .resolve(input, targets)
    .pipe(Effect.tap(({ scope }) => requirePermission(declaration.permission, scope)));
};

/** Resolves `request` without running it or checking its permission. */
export const resolveWriteRequest = <K extends WriteOperation, E extends TargetErrors>(
  targets: WriteTargets<E>,
  request: WriteRequest<K>,
): Effect.Effect<WriteResolution<K>, E[WriteLookups[K]]> => {
  const declaration = writeDeclarations[request.operation];
  return Effect.map(declaration.resolve(request.input, targets), (found) => ({
    target: CallTarget.make(found.target.slice(0, 300)),
    scope: found.scope,
    permission: declaration.permission,
    request: { operation: request.operation, input: found.input },
  }));
};
