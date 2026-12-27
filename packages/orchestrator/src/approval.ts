import { workContext } from "./credentials.ts";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import type { Source } from "@usine/core/expression";
import { ApprovalRequirement } from "@usine/core/loop";
import { type ApprovalBasis, ApprovalDecision } from "@usine/core/run/approval";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import type { ApprovalNotes } from "@usine/plugin/source";
import { Effect, Option, Result, Schema } from "effect";
import { streamEnvironment, streamValues } from "./stream-environment.ts";

/** Returns what an item's source adds to an approval `policy`. */
export type ApprovalNotesFor = (policy: Source) => ApprovalNotes;

/** The notes of a source that adds nothing to an approval. */
export const noApprovalNotes: ApprovalNotesFor = () => ({
  required: Option.none(),
  labels: [],
  askLabel: Option.none(),
});

/**
 * Evaluates approval against the event snapshot, requiring approval if evaluation fails. The
 * item's source can require approval for a policy before the policy is evaluated. The decision
 * keeps the condition, what decided it, and the labels that the source read.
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
      approvalDecision: Option.some(
        ApprovalDecision.make({
          required: policy === "required",
          basis: "loop",
          condition: null,
          error: null,
          askLabel: null,
          labels: [],
        }),
      ),
    };
  }
  const { required, labels, askLabel } = notesFor(policy);
  const decided = (approval: ApprovalRequirement, basis: ApprovalBasis, error: string | null) => ({
    approval,
    approvalDecision: Option.some(
      ApprovalDecision.make({
        required: approval === "required",
        basis,
        condition: policy,
        error,
        askLabel: Option.getOrNull(askLabel),
        labels,
      }),
    ),
  });
  if (Option.isSome(required)) {
    const hold = required.value;
    const error = hold.basis === "condition-error" ? hold.error : null;
    yield* Effect.logInfo("Required approval: the item's source requires it for this condition", {
      loop: loop.name,
      repository: repository.name,
      expression: policy,
      basis: hold.basis,
      error,
    });
    return decided("required", hold.basis, error);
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
    return decided("required", "condition-error", evaluated.failure.message);
  }
  const approval: ApprovalRequirement = evaluated.success ? "required" : "none";
  yield* Effect.logInfo("Evaluated approval condition", {
    loop: loop.name,
    repository: repository.name,
    expression: policy,
    value: evaluated.success,
    approval,
  });
  return decided(approval, "condition", null);
});
