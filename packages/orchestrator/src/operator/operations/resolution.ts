import type { WorkflowRerun } from "@usine/core/ci";
import type { WorkflowItem } from "../../ci/ci.ts";
import { type AccessDenied, type AccessScope, requirePermission } from "@usine/core/access";
import { type CallEffect, CallTarget, type WritePermission } from "@usine/core/permission-request";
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

/** A supervisor turn's call names an operation or a target that a turn can't request. */
export class CallRefusedError extends Schema.TaggedError<
  CallRefusedError,
  Brand.Brand<"@usine/orchestrator/operator/operations/resolution/CallRefusedError">
>("@usine/orchestrator/CallRefusedError")("CallRefusedError", {
  /** The text that the supervisor reads, such as where a member makes the change instead. */
  message: Schema.String,
}) {}

/** A supervisor turn's call of `request`, resolved without running it. */
export interface CallResolution<Request> {
  readonly target: CallTarget;
  readonly effects?: ReadonlyArray<CallEffect> | undefined;
  readonly scope: AccessScope;
  readonly permission: WritePermission;
  /** The request with its input as resolved, such as a short loop name qualified with its project. */
  readonly request: Request;
}

/** A write operation's call as the Operator resolves it, without running it. */
export type WriteResolution<K extends WriteOperation = WriteOperation> = CallResolution<
  WriteRequest<K>
>;

/**
 * Runs `lookup` for a supervisor permission request. A lookup that fails is the `noun` of the call
 * not found.
 */
export const findable = <A, E extends { readonly _tag: string }>(
  noun: string,
  lookup: Effect.Effect<A, E>,
) =>
  lookup.pipe(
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

/**
 * Runs `lookup` for a supervisor permission request and checks that the caller can read the scope
 * of what it finds. A lookup that fails, or a scope that the caller can't read, is the `noun` of
 * the call not found.
 */
export const readable = <A, E extends { readonly _tag: string }>(
  noun: string,
  lookup: Effect.Effect<A, E>,
  scopeOf: (found: A) => AccessScope,
) => findable(noun, lookup.pipe(Effect.tap((found) => requirePermission("read", scopeOf(found)))));

const itself = (scope: AccessScope) => scope;

/** The target of a call in words, cut to the 300 characters that a stored call keeps. */
export const callTarget = (text: string) => CallTarget.make(text.slice(0, 300));

/**
 * Returns `targets` for a supervisor permission request: each target is found only for a caller
 * who can read its scope, and a target that fails, or that the caller can't read, is not found.
 */
export const readableTargets = <E extends SameTargetErrors<{ readonly _tag: string }>>(
  targets: WriteTargets<E>,
): WriteTargets<SameTargetErrors<CallTargetNotFoundError>> => ({
  run: (runId) => readable("run", targets.run(runId), ({ scope }) => scope),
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
  workflowItems: (
    workflow: WorkflowRerun,
  ) => Effect.Effect<ReadonlyArray<WorkflowItem>, E["repository"]>,
): Effect.Effect<WriteResolution<K>, E[WriteLookups[K]] | E["repository"]> => {
  const declaration = writeDeclarations[request.operation];
  return Effect.gen(function* () {
    const found = yield* declaration.resolve(request.input, targets);
    const effects =
      "workflow" in found.effects
        ? (yield* workflowItems(found.effects.workflow)).map(({ item, head }): CallEffect => ({
            kind: "checks",
            id: item,
            head,
          }))
        : found.effects;
    return {
      target: callTarget(found.target),
      effects,
      scope: found.scope,
      permission: declaration.permission,
      request: { operation: request.operation, input: found.input },
    };
  });
};
