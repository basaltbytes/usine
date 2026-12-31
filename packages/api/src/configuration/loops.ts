import { DeclaredEffect } from "@usine/core/effect";
import { LoopFileName, LoopName, OutcomeName, PriorityValue } from "@usine/core/loop";
import { GitHubLabelName } from "@usine/core/label";
import { ConfigProblem } from "@usine/core/configuration";
import { LaneItemState } from "@usine/core/project";
import { StreamName } from "@usine/core/plugin";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/** A loop draft identified by name, supplied as either form JSON or Markdown text. */
export const LoopDraft = Schema.Union([
  Schema.Struct({
    name: LoopFileName,
    value: Schema.Json,
    text: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    name: LoopFileName,
    text: Schema.String,
    value: Schema.optionalKey(Schema.Never),
  }),
]);
/** A loop draft identified by name, supplied as either form JSON or Markdown text. */
export type LoopDraft = typeof LoopDraft.Type;
/** The labels that a loop adds to and removes from an item at one moment. */
const LabelChangeJson = Schema.Struct({
  add: Schema.Array(GitHubLabelName),
  remove: Schema.Array(GitHubLabelName),
});

/**
 * The fields of a loop's form JSON that draw its label flow: its name, its trigger's stream,
 * condition, and labels, and its `labels`, `outcomes`, and `effects`. Decoding ignores the other
 * fields, which a client that writes the flow back keeps from the stored value.
 */
export const FlowLoopJson = Schema.Struct({
  name: LoopName,
  trigger: Schema.Struct({
    on: StreamName,
    if: Schema.optionalKey(Schema.String),
    label: GitHubLabelName.pipe(Schema.Array, Schema.optionalKey),
    without: GitHubLabelName.pipe(Schema.Array, Schema.optionalKey),
  }),
  labels: Schema.Union([
    Schema.TaggedStruct("None", {}),
    Schema.TaggedStruct("Some", {
      value: Schema.Struct({
        onStart: Schema.optionalKey(LabelChangeJson),
        onQuestion: Schema.optionalKey(LabelChangeJson),
        onBlocked: Schema.optionalKey(LabelChangeJson),
        onGreen: Schema.optionalKey(
          Schema.Struct({
            ...LabelChangeJson.fields,
            pullRequest: Schema.optionalKey(LabelChangeJson),
          }),
        ),
        outcomes: Schema.optionalKey(
          Schema.Record(
            OutcomeName,
            Schema.Struct({
              when: Schema.String,
              charge: Schema.optionalKey(Schema.Boolean),
              ...LabelChangeJson.fields,
            }),
          ),
        ),
      }),
    }),
  ]),
  /** The outcomes declared beside `labels`, which change no label of their own. */
  outcomes: Schema.optionalKey(
    Schema.Record(
      OutcomeName,
      Schema.Struct({ when: Schema.String, charge: Schema.optionalKey(Schema.Boolean) }),
    ),
  ),
  /** The loop's effects of every kind; the `github.labels` ones change labels. */
  effects: DeclaredEffect.pipe(Schema.Array, Schema.optionalKey),
});
export type FlowLoopJson = typeof FlowLoopJson.Type;

/** Validation problems in a loop draft. An empty list means validation passed. */
export class LoopCheck extends Schema.Class<
  LoopCheck,
  Brand.Brand<"@usine/api/configuration/loops/LoopCheck">
>("LoopCheck")({
  /** Validation problems with field paths; empty when the draft is valid. */
  problems: Schema.Array(ConfigProblem),
}) {}
/**
 * A loop draft to evaluate against stored items without submitting runs, with an optional item for
 * prompt rendering.
 */
export class LoopPreviewRequest extends Schema.Class<
  LoopPreviewRequest,
  Brand.Brand<"@usine/api/configuration/loops/LoopPreviewRequest">
>("LoopPreviewRequest")({
  /** The project-qualified loop identity used to validate the draft. */
  name: LoopFileName,
  /** The loop form JSON to validate and evaluate. */
  value: Schema.Json,
  /** The stored item for prompt rendering; omitted to render the first matching item. */
  itemKey: Schema.optionalKey(ItemKey),
}) {}
export class LoopPreviewItem extends Schema.Class<
  LoopPreviewItem,
  Brand.Brand<"@usine/api/configuration/loops/LoopPreviewItem">
>("LoopPreviewItem")({
  itemKey: ItemKey,
  repository: RepositoryName,
  kind: Schema.Literals(["issue", "pr"]),
  number: PullRequestNumber,
  title: Schema.String,
  url: Schema.String,
  state: LaneItemState,
  /** The evaluated queue priority; zero when evaluation fails. */
  priority: PriorityValue,
}) {}
/** Matching stored items and a rendered prompt for a loop draft, with per-item failures. */
export class LoopPreview extends Schema.Class<
  LoopPreview,
  Brand.Brand<"@usine/api/configuration/loops/LoopPreview">
>("LoopPreview")({
  /** The draft trigger stream. */
  stream: StreamName,
  /** Up to 20 matching stored issues or pull requests; schedule previews return no items. */
  items: Schema.Array(LoopPreviewItem),
  /** The total matching item count before the preview result limit. */
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * The rendered prompt for the requested item or first match, or null when no prompt could be
   * rendered.
   */
  prompt: Schema.NullOr(Schema.Struct({ itemKey: ItemKey, text: Schema.String })),
  /** Selected repositories without stored items for the trigger stream. */
  repositoriesWithoutItems: Schema.Array(RepositoryName),
  /** Per-item evaluation or prompt-rendering failures; other items still appear. */
  failures: Schema.Array(Schema.Struct({ itemKey: ItemKey, message: Schema.String })),
}) {}
