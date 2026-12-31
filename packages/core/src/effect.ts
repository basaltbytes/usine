import { type Brand, type Effect, type Option, Schema } from "effect";
import type { AttemptId } from "./attempt/attempt.ts";
import type { InstanceId } from "./instance.ts";
import type { IssueNumber } from "./issue.ts";
import { ItemRef, type PullRequestNumber } from "./item.ts";
import type { LoopName, OutcomeName } from "./loop.ts";
import type { RepositoryName, CommitSha } from "./repository.ts";
import type { RunId } from "./run/id.ts";
import type { StepOutput } from "./step/output.ts";

export const EffectName = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+\.[a-z0-9_-]+$/u)).pipe(
  Schema.brand("EffectName"),
);
export type EffectName = typeof EffectName.Type;
export const GITHUB_LABELS = EffectName.make("github.labels");
export const LABEL_INSTRUCTIONS =
  "\n\nusine moves the labels of this issue or pull request. Do not add or remove labels.";
/** The `github.labels` target that selects the issues that the run opened. */
export const OPENED_ISSUE_TARGET = "opened_issue";
/**
 * What a `github.labels` effect changes labels on: the item that triggered the run, the pull request
 * whose CI passed, or the issues that the run opened.
 */
export const LabelTarget = Schema.Literals(["item", "pull_request", OPENED_ISSUE_TARGET]);
export type LabelTarget = typeof LabelTarget.Type;
export const CLOSING_MOMENTS = ["succeeded", "failed", "canceled", "handed_off"] as const;
export const LOOP_MOMENTS = [
  "start",
  "question",
  "blocked",
  "outcome",
  "ci_green",
  ...CLOSING_MOMENTS,
] as const;
export const EFFECT_MOMENTS = [...LOOP_MOMENTS, "tool"] as const;
export const EffectMoment = Schema.Literals(EFFECT_MOMENTS);
export type EffectMoment = typeof EffectMoment.Type;
export const afterCommit = (moment: EffectMoment, revertible: boolean) =>
  !revertible || CLOSING_MOMENTS.some((value) => value === moment);
export const MomentSelector = Schema.Union([
  Schema.Literals(LOOP_MOMENTS),
  Schema.String.check(Schema.isPattern(/^outcome\.[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
]);
export class DeclaredEffect extends Schema.Class<DeclaredEffect, Brand.Brand<"DeclaredEffect">>(
  "DeclaredEffect",
)({
  use: EffectName,
  on: Schema.NonEmptyArray(MomentSelector),
  with: Schema.Json,
}) {}
const OpenedIssueArguments = Schema.Struct({ target: Schema.Literal(OPENED_ISSUE_TARGET) });
/** Whether `entry` changes the labels of the issues that the run opened. */
export const labelsOpenedIssue = (entry: DeclaredEffect): boolean =>
  entry.use === GITHUB_LABELS && Schema.is(OpenedIssueArguments)(entry.with);
export class BoundEffect extends Schema.Class<BoundEffect, Brand.Brand<"BoundEffect">>(
  "BoundEffect",
)({
  effect: EffectName,
  target: Schema.OptionFromOptionalKey(ItemRef),
  args: Schema.Json,
}) {}
export const EffectKey = Schema.NonEmptyString.pipe(Schema.brand("EffectKey"));
export type EffectKey = typeof EffectKey.Type;
export const EffectFailureState = Schema.Literals(["failed", "unbound"]);
export const EffectOrigin = Schema.Literals(["driver", "operator", "ci", "agent"]);
export type EffectOrigin = typeof EffectOrigin.Type;
export class EffectRefusedError extends Schema.TaggedError<
  EffectRefusedError,
  Brand.Brand<"EffectRefusedError">
>()("EffectRefusedError", { message: Schema.NonEmptyString }) {}
export interface EffectHandoff {
  readonly fixRun: RunId;
  readonly fixLoop: LoopName;
  readonly head: CommitSha;
  readonly reason: string;
}
export interface EffectContext {
  readonly key: EffectKey;
  readonly instance: InstanceId;
  readonly run: { readonly id: RunId; readonly loop: LoopName; readonly attempt: AttemptId };
  readonly moment: EffectMoment;
  readonly outcome: Option.Option<OutcomeName>;
  readonly item: Option.Option<ItemRef>;
  readonly workRepository: RepositoryName;
  readonly pullRequest: Option.Option<PullRequestNumber>;
  /** The issues in `workRepository` that the attempt reported opening and usine verified. */
  readonly openedIssues: ReadonlyArray<IssueNumber>;
  readonly handoff: Option.Option<EffectHandoff>;
  readonly outputs: Effect.Effect<ReadonlyArray<StepOutput>, EffectRefusedError>;
}
export type BindingContext = Omit<EffectContext, "key" | "outputs">;
export const runValues = (context: BindingContext) => ({
  ...context.run,
  moment: context.moment,
  outcome: context.outcome._tag === "Some" ? context.outcome.value : null,
  pullRequest: context.pullRequest._tag === "Some" ? context.pullRequest.value : null,
  handoff: context.handoff._tag === "Some" ? { ...context.handoff.value } : null,
});
