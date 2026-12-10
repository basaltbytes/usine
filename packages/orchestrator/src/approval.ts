import type { ManagedRepo } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import { repositoryContext } from "@usine/config/payload-slices";
import { ApprovalRequirement } from "@usine/core/loop";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { readsActors } from "@usine/github/identity";
import { IssuePayload } from "@usine/github/polling";
import { Effect, Option, Result, Schema } from "effect";
import { streamEnvironment } from "./stream-environment.ts";

const LabelHistory = Schema.Struct({ labelEvents: IssuePayload.fields.labelEvents });

/**
 * Evaluates approval against the event snapshot, requiring approval if evaluation fails. With a
 * personal `identity`, an expression that reads label actors or authors always requires approval:
 * usine's label changes and the agents' pull requests, comments, and reviews have the operator as
 * their actor or author, so those fields can't tell them apart.
 */
export const approvalFor = Effect.fn("Loop.approvalFor")(function* (
  expressions: ExpressionEngine["Service"],
  identity: GitHubIdentityKind,
  loop: LoopFile,
  repository: Pick<ManagedRepo, "name">,
  payload: Schema.Json,
) {
  yield* Effect.annotateCurrentSpan({ loop: loop.name, repository: repository.name, identity });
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
  if (identity === "personal" && readsActors(policy)) {
    yield* Effect.logInfo(
      "Required approval: label actors and authors can't tell the operator's changes from usine's with a personal identity",
      { loop: loop.name, repository: repository.name, expression: policy },
    );
    return {
      approval: "required" as const,
      approvalReason: Option.some(
        `Approval required: with a personal identity, label actors and authors can't tell your changes from usine's (${policy})`,
      ),
    };
  }
  const environment = yield* streamEnvironment(loop.trigger.on);
  const evaluated = yield* expressions
    .evaluateBoolean(policy, environment, {
      repo: repositoryContext(repository),
      item: payload,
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
  const history = Schema.decodeUnknownOption(LabelHistory)(payload);
  const actors = Option.match(history, {
    onNone: () => [],
    onSome: ({ labelEvents }) =>
      Object.entries(labelEvents).map(([label, { actor }]) =>
        actor === null
          ? `Label "${label}" has an unknown actor`
          : `Label "${label}" was set by ${actor.login} (${actor.type})`,
      ),
  });
  const reason = [
    `Approval ${evaluated.success ? "required" : "not required"}: condition evaluated to ${evaluated.success} (${policy})`,
    ...actors,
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
