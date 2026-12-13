import { workContext } from "./credentials.ts";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import type { Source } from "@usine/core/expression";
import { ApprovalRequirement } from "@usine/core/loop";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import type { ApprovalNotes } from "@usine/plugin/source";
import { Effect, Option, Result, Schema } from "effect";
import { streamEnvironment, streamValues } from "./stream-environment.ts";

/** Returns the notes that an item's source adds to an approval `policy`. */
export type ApprovalNotesFor = (policy: Source) => ApprovalNotes;

/** The notes of a source that adds nothing to an approval. */
export const noApprovalNotes: ApprovalNotesFor = () => ({ required: Option.none(), notes: [] });

/**
 * Evaluates approval against the event snapshot, requiring approval if evaluation fails. The
 * item's source can require approval for a policy, with its reason, before the policy is
 * evaluated, and adds its `notes` to the reason of an evaluated policy.
 */
export const approvalFor = Effect.fn("Loop.approvalFor")(function* (
  expressions: ExpressionEngine["Service"],
  notesFor: ApprovalNotesFor,
  loop: LoopFile,
  repository: Pick<ManagedRepo, "name">,
  payload: Schema.Json,
) {
  yield* Effect.annotateCurrentSpan({ loop: loop.name, repository: repository.name });
  const policy = loop.approval;
  if (Schema.is(ApprovalRequirement)(policy)) {
    yield* Effect.logInfo("Applied fixed approval requirement", {
      loop: loop.name,
      repository: repository.name,
      approval: policy,
    });
    return {
      approval: policy,
      approvalReason: Option.some(
        policy === "required"
          ? "Approval required: the loop requires approval"
          : "Approval not required: the loop allows automatic starts",
      ),
    };
  }
  const notes = notesFor(policy);
  if (Option.isSome(notes.required)) {
    yield* Effect.logInfo("Required approval: the item's source requires it for this condition", {
      loop: loop.name,
      repository: repository.name,
      expression: policy,
      reason: notes.required.value,
    });
    return {
      approval: "required" as const,
      approvalReason: Option.some(notes.required.value),
    };
  }
  const environment = yield* streamEnvironment(loop.trigger.on);
  const evaluated = yield* expressions
    .evaluateBoolean(policy, environment, {
      repo: yield* workContext(repository),
      ...streamValues(loop.trigger.on, payload),
    })
    .pipe(Effect.result);
  if (Result.isFailure(evaluated)) {
    yield* Effect.logWarning("Approval evaluation failed; requiring approval", {
      loop: loop.name,
      repository: repository.name,
      expression: policy,
      errorTag: evaluated.failure._tag,
      message: evaluated.failure.message,
    });
    return {
      approval: "required" as const,
      approvalReason: Option.some(
        `Approval required: condition could not be evaluated (${policy}): ${evaluated.failure.message}`,
      ),
    };
  }
  const approval: ApprovalRequirement = evaluated.success ? "required" : "none";
  const reason = [
    `Approval ${evaluated.success ? "required" : "not required"}: condition evaluated to ${evaluated.success} (${policy})`,
    ...notes.notes,
  ].join(". ");
  yield* Effect.logInfo("Evaluated approval condition", {
    loop: loop.name,
    repository: repository.name,
    expression: policy,
    value: evaluated.success,
    approval,
  });
  return { approval, approvalReason: Option.some(reason) };
});
