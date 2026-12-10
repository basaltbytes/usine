import { LoopFile } from "@usine/config/loop";
import type { GitHubLabelName } from "@usine/core/label";
import { OutcomeName, type LoopName } from "@usine/core/loop";
import type { StreamName } from "@usine/core/plugin";
import type { StreamView } from "@usine/orchestrator/operator";
import { Option, Result, Schema } from "effect";
import { objectValue } from "~/lib/configuration/json";

export type Labels = ReadonlyArray<GitHubLabelName>;

/** Returns a loop's name without its project. */
export const shortName = (loop: string) => loop.slice(loop.indexOf("/") + 1);

/** The labels that usine adds to and removes from an item at one moment. */
export type LabelChange = { readonly add: Labels; readonly remove: Labels };

export type FlowOutcome = LabelChange & { readonly name: OutcomeName; readonly when: string };

/** `pullRequest` is `null` when the loop changes no label on the pull request. */
type GreenChange = LabelChange & { readonly pullRequest: LabelChange | null };

export type FlowLabels = {
  readonly onStart: LabelChange | null;
  readonly onQuestion: LabelChange | null;
  readonly onBlocked: LabelChange | null;
  /** Declared exactly when the loop has a CI policy. */
  readonly onGreen: GreenChange | null;
  readonly outcomes: ReadonlyArray<FlowOutcome>;
};

/** The part of an item loop that the Flow view draws and edits. */
export type FlowLoop = {
  readonly name: LoopName;
  readonly stream: StreamName;
  /** `pr` on a stream whose items are pull requests, else `issue`. */
  readonly kind: ItemKind;
  /** Whether the trigger has an `if` condition, so it can start on no label. */
  readonly condition: boolean;
  readonly label: Labels;
  readonly without: Labels;
  /** `null` when the loop declares no `labels` and leaves label changes to the agent. */
  readonly labels: FlowLabels | null;
};

type MomentKind = "start" | "green" | "green-pr" | "outcome" | "question" | "blocked";

/** A moment of a loop, as an edit names it: by its kind, and an outcome by its name. */
export type MomentRef =
  | { readonly kind: Exclude<MomentKind, "outcome"> }
  | { readonly kind: "outcome"; readonly outcome: OutcomeName };

/** A moment at which usine changes labels, with the change the loop declares for it. */
export type Moment =
  | {
      readonly kind: Exclude<MomentKind, "outcome">;
      readonly id: Exclude<MomentKind, "outcome">;
      readonly change: LabelChange;
    }
  | {
      readonly kind: "outcome";
      readonly id: `outcome:${string}`;
      readonly outcome: FlowOutcome;
      readonly change: LabelChange;
    };

export type MomentId = Moment["id"];

export const momentRef = (moment: Moment): MomentRef =>
  moment.kind === "outcome"
    ? { kind: "outcome", outcome: moment.outcome.name }
    : { kind: moment.kind };

/** A line from a row of a loop to a label that usine adds at that moment. */
export type FlowLine = {
  readonly id: string;
  readonly loop: LoopName;
  readonly moment: MomentId;
  readonly label: GitHubLabelName;
};

const LoopJson = Schema.toCodecJson(LoopFile);

/** The change of a moment that changes no label. */
export const noChange: LabelChange = { add: [], remove: [] };

const change = (declared: { readonly add: Labels; readonly remove: Labels }): LabelChange => ({
  add: declared.add,
  remove: declared.remove,
});

const optionalChange = (declared: Option.Option<LabelChange>) =>
  Option.match(declared, { onNone: () => null, onSome: change });

/**
 * Reads a stored loop's form JSON. Returns `null` for a loop on a stream that `streams` doesn't
 * list as a stream of items, such as a schedule loop, and fails with the decoding message for a
 * value that isn't a loop.
 */
export const readFlowLoop = (
  value: Schema.Json,
  streams: ReadonlyArray<StreamView>,
): Result.Result<FlowLoop | null, string> =>
  Result.match(Schema.decodeResult(LoopJson)(value), {
    onFailure: (error) => Result.fail(error.message),
    onSuccess: ({ name, trigger, labels }) => {
      const stream = streams.find((candidate) => candidate.name === trigger.on);
      return Result.succeed(
        stream?.subject !== "item"
          ? null
          : {
              name,
              stream: trigger.on,
              kind: stream.pullRequest ? "pr" : "issue",
              condition: trigger.if !== undefined,
              label: trigger.label,
              without: trigger.without,
              labels: Option.match(labels, {
                onNone: () => null,
                onSome: (declared) => ({
                  onStart: optionalChange(declared.onStart),
                  onQuestion: optionalChange(declared.onQuestion),
                  onBlocked: optionalChange(declared.onBlocked),
                  onGreen: Option.match(declared.onGreen, {
                    onNone: () => null,
                    onSome: (green) => ({
                      ...change(green),
                      pullRequest: optionalChange(green.pullRequest),
                    }),
                  }),
                  outcomes: Option.match(declared.outcomes, {
                    onNone: () => [],
                    onSome: (outcomes) =>
                      Object.entries(outcomes).map(([outcome, { when, add, remove }]) => ({
                        name: OutcomeName.make(outcome),
                        when,
                        add,
                        remove,
                      })),
                  }),
                }),
              }),
            },
      );
    },
  });

const changeJson = ({ add, remove }: LabelChange): Schema.JsonObject => ({
  add: [...add],
  remove: [...remove],
});

/** Returns `entries` as a JSON object without the entries whose value is `null`. */
const present = (
  entries: ReadonlyArray<readonly [string, Schema.Json | null]>,
): Schema.JsonObject =>
  Object.fromEntries(
    entries.flatMap(([key, value]) => (value === null ? [] : [[key, value] as const])),
  );

const optionalJson = (change: LabelChange | null) => (change === null ? null : changeJson(change));

const labelsJson = (labels: FlowLabels): Schema.JsonObject =>
  present([
    ["onStart", optionalJson(labels.onStart)],
    ["onQuestion", optionalJson(labels.onQuestion)],
    ["onBlocked", optionalJson(labels.onBlocked)],
    [
      "onGreen",
      labels.onGreen === null
        ? null
        : {
            ...changeJson(labels.onGreen),
            ...present([["pullRequest", optionalJson(labels.onGreen.pullRequest)]]),
          },
    ],
    [
      "outcomes",
      labels.outcomes.length === 0
        ? null
        : Object.fromEntries(
            labels.outcomes.map(({ name, when, ...outcome }) => [
              name,
              { when, ...changeJson(outcome) },
            ]),
          ),
    ],
  ]);

const declaresNothing = (labels: FlowLabels) =>
  labels.onStart === null &&
  labels.onQuestion === null &&
  labels.onBlocked === null &&
  labels.onGreen === null &&
  labels.outcomes.length === 0;

/**
 * Returns the stored form JSON `base` of a loop with the trigger labels and `labels` of `loop`.
 * Every other field keeps its stored value, and a loop that declared no `labels` and still
 * declares no change keeps none.
 */
export const writeFlowLoop = (base: Schema.JsonObject, loop: FlowLoop): Schema.JsonObject => {
  const { label: _label, without: _without, ...trigger } = objectValue(base.trigger);
  const labels = loop.labels;
  return {
    ...base,
    // An empty `label` or `without` list is left out, as the trigger's encoding does.
    trigger: {
      ...trigger,
      ...present([
        ["label", loop.label.length === 0 ? null : [...loop.label]],
        ["without", loop.without.length === 0 ? null : [...loop.without]],
      ]),
    },
    labels:
      labels === null || (declaresNothing(labels) && objectValue(base.labels)._tag === "None")
        ? { _tag: "None" }
        : { _tag: "Some", value: labelsJson(labels) },
  };
};

/**
 * Returns every moment at which `loop` can change labels, in the order the Flow view lists them: at
 * start, each outcome, CI passes (on the pull request too for an issue loop), question, blocked.
 */
export const moments = (loop: FlowLoop): ReadonlyArray<Moment> => {
  const labels = loop.labels;
  const green = labels?.onGreen ?? null;
  return [
    { kind: "start", id: "start", change: labels?.onStart ?? noChange },
    ...(labels?.outcomes ?? []).map(
      (outcome) =>
        ({
          kind: "outcome",
          id: `outcome:${outcome.name}`,
          outcome,
          change: change(outcome),
        }) as const,
    ),
    ...(green === null ? [] : [{ kind: "green", id: "green", change: change(green) } as const]),
    ...(green === null || loop.kind !== "issue"
      ? []
      : [{ kind: "green-pr", id: "green-pr", change: green.pullRequest ?? noChange } as const]),
    { kind: "question", id: "question", change: labels?.onQuestion ?? noChange },
    { kind: "blocked", id: "blocked", change: labels?.onBlocked ?? noChange },
  ];
};

/** Whether `moment` adds or removes a label. */
const changesLabels = (moment: Moment): boolean =>
  moment.change.add.length > 0 || moment.change.remove.length > 0;

/**
 * Returns the rows of `loop`'s node: the moments that change a label, and moment `open`, whose
 * editor is open, so that the row stays while its last label is taken out.
 */
export const rows = (loop: FlowLoop, open: MomentId | null = null): ReadonlyArray<Moment> =>
  moments(loop).filter((moment) => changesLabels(moment) || moment.id === open);

/** A field of the loop drawer that a validation problem can concern. */
export type ProblemField =
  | "trigger"
  | "condition"
  | "agent"
  | "prompt"
  | "approval"
  | "ci"
  | "cycles"
  | "permissions"
  | "check"
  | "step"
  | "priority";

/** Returns the drawer field of a top-level key of the loop's form JSON, or `loop` for none. */
const fieldOf = (key: string | number | undefined): ProblemField | "loop" => {
  switch (key) {
    case "agent":
      return "agent";
    case "body":
      return "prompt";
    case "approval":
      return "approval";
    case "ci":
      return "ci";
    case "maxCycles":
      return "cycles";
    case "permissions":
      return "permissions";
    case "check":
      return "check";
    case "step":
      return "step";
    case "priority":
      return "priority";
    default:
      return "loop";
  }
};

/**
 * Where a validation problem at `path` in a loop's form JSON shows: a row, a field of the loop
 * drawer, or the loop as a whole.
 */
export const problemPlace = (
  path: ReadonlyArray<string | number>,
): MomentId | ProblemField | "loop" => {
  const [field, ...rest] = path;
  if (field === "trigger") return rest[0] === "if" ? "condition" : "trigger";
  if (field !== "labels") return fieldOf(field);
  // An Option in form JSON can put its `value` key in the path.
  const [key, name] = rest[0] === "value" ? rest.slice(1) : rest;
  switch (key) {
    case "onStart":
      return "start";
    case "onQuestion":
      return "question";
    case "onBlocked":
      return "blocked";
    case "onGreen":
      return name === "pullRequest" ? "green-pr" : "green";
    case "outcomes":
      return name === undefined ? "loop" : `outcome:${String(name)}`;
    default:
      return "loop";
  }
};

export const lineId = (loop: LoopName, moment: MomentId, label: string) =>
  `${loop}|${moment}|${label}`;

/** Returns the id of the connector from label `label`, which `loop` starts on, into the loop. */
export const startId = (loop: LoopName, label: string) => `${loop}|trigger|${label}`;

/** A connector from a label that a loop starts on into the loop. */
export type FlowStart = {
  readonly id: string;
  readonly loop: LoopName;
  readonly label: GitHubLabelName;
};

/** Returns one connector for each label that `loops` start on, in loop and declaration order. */
export const starts = (loops: ReadonlyArray<FlowLoop>): ReadonlyArray<FlowStart> =>
  loops.flatMap((loop) =>
    loop.label.map((label) => ({ id: startId(loop.name, label), loop: loop.name, label })),
  );

/** The kind of item that a loop runs on, or that carries a label. */
export type ItemKind = "issue" | "pr";

/** Returns the kind of item whose labels usine changes at `moment` of `loop`. */
export const momentItem = (loop: FlowLoop, moment: Moment): ItemKind =>
  moment.kind === "green-pr" ? "pr" : loop.kind;

/** Returns one line for each label that `loops` add, in loop, moment, and declaration order. */
export const lines = (loops: ReadonlyArray<FlowLoop>): ReadonlyArray<FlowLine> =>
  loops.flatMap((loop) =>
    rows(loop).flatMap((moment) =>
      moment.change.add.map((label) => ({
        id: lineId(loop.name, moment.id, label),
        loop: loop.name,
        moment: moment.id,
        label,
      })),
    ),
  );
