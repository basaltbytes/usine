import { FlowLoopJson, type StreamView } from "@usine/api/configuration";
import { GITHUB_LABELS, LabelTarget, type DeclaredEffect } from "@usine/core/effect";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import { LoopLabelChange, OutcomeName, type LoopName } from "@usine/core/loop";
import { PluginName, type StreamName } from "@usine/core/plugin";
import { Effect, Option, Result, Schema } from "effect";
import { objectValue } from "~/lib/configuration/json";

export type Labels = ReadonlyArray<GitHubLabelName>;

/** Returns a loop's name without its project. */
export const shortName = (loop: string) => loop.slice(loop.indexOf("/") + 1);

/** The labels that usine adds to and removes from an item at one moment. */
export type LabelChange = { readonly add: Labels; readonly remove: Labels };

export type FlowOutcome = LabelChange & {
  readonly name: OutcomeName;
  readonly when: string;
  readonly charge?: boolean;
};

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

/** A `github.labels` effect of a loop. The Flow view shows it, and changes only its label names. */
export type LabelEffect = LabelChange & {
  /** Its position in the loop's `effects`. */
  readonly index: number;
  /** The moments that it applies at, such as `start` or `outcome.passed`. */
  readonly on: DeclaredEffect["on"];
  readonly target: LabelTarget;
};

/** The part of a loop that the Flow view draws and edits. */
export type FlowLoop = {
  readonly name: LoopName;
  readonly stream: StreamName;
  /** The kind of item that the loop runs on, or `null` on a stream of anything else. */
  readonly kind: ItemKind | null;
  /** Whether the stream's events carry labels, which the trigger can start on and skip. */
  readonly labeledEvents: boolean;
  /** Whether a loop on the stream can declare `labels`. */
  readonly declaresLabels: boolean;
  /** Whether the trigger has an `if` condition, so it can start on no label. */
  readonly condition: boolean;
  readonly label: Labels;
  readonly without: Labels;
  /** `null` when the loop declares no `labels` and leaves label changes to the agent. */
  readonly labels: FlowLabels | null;
  /** The outcomes declared beside `labels`. Only effects change labels at them. */
  readonly outcomes: ReadonlyArray<FlowOutcome>;
  readonly effects: ReadonlyArray<LabelEffect>;
};

export type MomentKind = "start" | "green" | "green-pr" | "outcome" | "question" | "blocked";

/** A moment of a loop, as an edit names it: by its kind, and an outcome by its name. */
export type MomentRef =
  | { readonly kind: Exclude<MomentKind, "outcome"> }
  | { readonly kind: "outcome"; readonly outcome: OutcomeName };

/** What usine changes at a moment, on one target. */
type MomentChange = {
  readonly target: LabelTarget;
  /** The labels that `labels` and the loop's effects change together. */
  readonly change: LabelChange;
  /** The part of `change` in `labels`, or `null` for a change that the Flow view can't edit. */
  readonly declared: LabelChange | null;
};

/** A moment at which usine changes the labels of one target. */
export type Moment = MomentChange &
  (
    | {
        readonly kind: Exclude<MomentKind, "outcome">;
        readonly id: Exclude<MomentKind, "outcome">;
      }
    | {
        readonly kind: "outcome";
        /** `opened-issue` is the change on the issues that the run opened. */
        readonly id: `outcome:${string}` | `opened-issue:${string}`;
        readonly outcome: FlowOutcome;
      }
  );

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

/** The change of a moment that changes no label. */
export const noChange: LabelChange = { add: [], remove: [] };

/** Returns `labels` without the later spellings of a label that it already has. */
export const uniqueLabels = (labels: Labels): Labels => {
  const names = labels.map(canonicalLabelName);
  return labels.filter((_, index) => names.indexOf(names[index] ?? "") === index);
};

const change = (declared: { readonly add: Labels; readonly remove: Labels }): LabelChange => ({
  add: declared.add,
  remove: declared.remove,
});

const optionalChange = (declared: LabelChange | undefined) =>
  declared === undefined ? null : change(declared);

const LabelEffectArguments = Schema.Struct({
  ...LoopLabelChange.fields,
  target: LabelTarget.pipe(Schema.withDecodingDefaultKey(Effect.succeed("item" as const))),
});
const decodeLabelEffect = Schema.decodeUnknownOption(LabelEffectArguments);

const labelEffects = (effects: ReadonlyArray<DeclaredEffect>): ReadonlyArray<LabelEffect> =>
  effects.flatMap((entry, index) =>
    entry.use === GITHUB_LABELS
      ? Option.toArray(decodeLabelEffect(entry.with)).map((args) => ({
          index,
          on: entry.on,
          ...args,
        }))
      : [],
  );

/** Returns the name of the plugin that has `stream`: the first segment of the stream's name. */
export const streamPlugin = (stream: StreamName): PluginName =>
  PluginName.make(stream.split(".")[0] ?? stream);

/**
 * Returns the kind of item on `stream`: `issue` on a stream, other than one of pull requests, whose
 * loops can declare `labels`, because usine changes labels only on issues and pull requests. `null`
 * for every other stream, also one whose events carry labels of their own.
 */
export const streamItem = ({
  pullRequest,
  loopKeys,
}: Pick<StreamView, "pullRequest" | "loopKeys">): ItemKind | null =>
  pullRequest ? "pr" : loopKeys.includes("labels") ? "issue" : null;

/**
 * Reads a stored loop's form JSON, or fails with the decoding message for a value that isn't a
 * loop. A loop on a stream that `streams` doesn't list, such as one of a removed plugin, reads as a
 * loop without an item to label.
 */
export const readFlowLoop = (
  value: Schema.Json,
  streams: ReadonlyArray<StreamView>,
): Result.Result<FlowLoop, string> =>
  Result.match(Schema.decodeUnknownResult(FlowLoopJson)(value), {
    onFailure: (error) => Result.fail(error.message),
    onSuccess: ({ name, trigger, labels, outcomes, effects }) => {
      const stream = streams.find((candidate) => candidate.name === trigger.on);
      return Result.succeed({
        name,
        stream: trigger.on,
        kind: stream === undefined ? null : streamItem(stream),
        labeledEvents: stream?.labels === true,
        declaresLabels: stream?.loopKeys.includes("labels") === true,
        condition: trigger.if !== undefined,
        label: trigger.label ?? [],
        without: trigger.without ?? [],
        labels:
          labels._tag === "None"
            ? null
            : {
                onStart: optionalChange(labels.value.onStart),
                onQuestion: optionalChange(labels.value.onQuestion),
                onBlocked: optionalChange(labels.value.onBlocked),
                onGreen:
                  labels.value.onGreen === undefined
                    ? null
                    : {
                        ...change(labels.value.onGreen),
                        pullRequest: optionalChange(labels.value.onGreen.pullRequest),
                      },
                outcomes: Object.entries(labels.value.outcomes ?? {}).map(([outcome, value]) => ({
                  name: OutcomeName.make(outcome),
                  ...value,
                })),
              },
        outcomes: Object.entries(outcomes ?? {}).map(([outcome, value]) => ({
          name: OutcomeName.make(outcome),
          ...value,
          ...noChange,
        })),
        effects: labelEffects(effects ?? []),
      });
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
            labels.outcomes.map(({ name, when, charge, ...outcome }) => [
              name,
              { when, ...present([["charge", charge ?? null]]), ...changeJson(outcome) },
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

const isArray = (value: Schema.Json | undefined): value is Schema.JsonArray => Array.isArray(value);

/**
 * Returns the stored `effects` with the label names of `effects`. Each entry keeps its other fields
 * and the lists it leaves out: the server refuses even an empty `remove` on an opened issue.
 */
const effectsJson = (
  stored: Schema.JsonArray,
  effects: ReadonlyArray<LabelEffect>,
): Schema.JsonArray =>
  stored.map((entry, index) => {
    const effect = effects.find((other) => other.index === index);
    if (effect === undefined) return entry;
    const args = objectValue(objectValue(entry).with);
    return {
      ...objectValue(entry),
      with: {
        ...args,
        ...present([
          ["add", args.add === undefined ? null : [...effect.add]],
          ["remove", args.remove === undefined ? null : [...effect.remove]],
        ]),
      },
    };
  });

/**
 * Returns the stored form JSON `base` of a loop with the trigger labels, the `labels`, and the label
 * names in the effects of `loop`. Every other field keeps its stored value, and a loop that declared no `labels` and still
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
    ...present([
      ["effects", isArray(base.effects) ? effectsJson(base.effects, loop.effects) : null],
    ]),
  };
};

/** Returns the row that shows an effect on `target` at `selector`, or `null` when none does. */
const effectRow = (
  selector: DeclaredEffect["on"][number],
  target: LabelTarget,
): MomentId | null => {
  const outcome = selector.startsWith("outcome.") ? selector.slice("outcome.".length) : null;
  switch (target) {
    case "opened_issue":
      return outcome === null ? null : `opened-issue:${outcome}`;
    case "pull_request":
      return selector === "ci_green" ? "green-pr" : null;
    case "item":
      switch (selector) {
        case "start":
        case "question":
        case "blocked":
          return selector;
        case "ci_green":
          return "green";
        default:
          return outcome === null ? null : `outcome:${outcome}`;
      }
  }
};

/**
 * Returns every moment at which `loop` can change labels, in the order the Flow view lists them: at
 * start, each outcome, CI passes (on the pull request too for an issue loop), question, blocked. An
 * outcome that labels the issues that the run opened has a second entry for them.
 */
export const moments = (loop: FlowLoop): ReadonlyArray<Moment> => {
  const { labels, kind, declaresLabels } = loop;
  const green = labels?.onGreen ?? null;
  const effectsAt = (id: MomentId) =>
    loop.effects.filter(({ on, target }) =>
      on.some((selector) => effectRow(selector, target) === id),
    );
  const changeAt = (id: MomentId, target: LabelTarget, declared: LabelChange | null) => {
    const all = [declared ?? noChange, ...effectsAt(id)];
    return {
      target,
      change: {
        add: uniqueLabels(all.flatMap(({ add }) => add)),
        remove: uniqueLabels(all.flatMap(({ remove }) => remove)),
      },
      declared: declaresLabels ? declared : null,
    };
  };
  const outcomeMoments = (
    outcome: FlowOutcome,
    declared: LabelChange | null,
  ): ReadonlyArray<Moment> => {
    const id = `outcome:${outcome.name}` as const;
    const opened = `opened-issue:${outcome.name}` as const;
    return [
      { kind: "outcome", id, outcome, ...changeAt(id, "item", declared) },
      ...(effectsAt(opened).length === 0
        ? []
        : [
            {
              kind: "outcome",
              id: opened,
              outcome,
              ...changeAt(opened, "opened_issue", null),
            } as const,
          ]),
    ];
  };
  const simple = (
    id: Exclude<MomentKind, "outcome">,
    declared: LabelChange | null,
    target: LabelTarget = "item",
  ): Moment => ({ kind: id, id, ...changeAt(id, target, declared) });
  return [
    simple("start", labels?.onStart ?? noChange),
    ...(labels?.outcomes ?? []).flatMap((outcome) => outcomeMoments(outcome, change(outcome))),
    ...loop.outcomes.flatMap((outcome) => outcomeMoments(outcome, null)),
    ...(green === null && effectsAt("green").length === 0
      ? []
      : [simple("green", green === null ? null : change(green))]),
    ...((green === null || kind === "pr") && effectsAt("green-pr").length === 0
      ? []
      : [
          simple(
            "green-pr",
            green === null ? null : (green.pullRequest ?? noChange),
            "pull_request",
          ),
        ]),
    simple("question", labels?.onQuestion ?? noChange),
    simple("blocked", labels?.onBlocked ?? noChange),
  ];
};

/** Whether `change` adds or removes a label. */
export const changesLabels = ({ add, remove }: LabelChange): boolean =>
  add.length > 0 || remove.length > 0;

/**
 * Returns the rows of `loop`'s node: the moments that change a label, and moment `open`, whose
 * editor is open, so that the row stays while its last label is taken out.
 */
export const rows = (loop: FlowLoop, open: MomentId | null = null): ReadonlyArray<Moment> =>
  moments(loop).filter(({ id, change }) => changesLabels(change) || id === open);

/** A field of the loop drawer that a validation problem can concern. */
export type ProblemField =
  | "trigger"
  | "condition"
  | "agent"
  | "prompt"
  | "approval"
  | "ci"
  | "cycles"
  | "item"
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
    case "item":
      return "item";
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

/** Returns the kind of item that `target` is for `loop`, or `null` when it has no item. */
export const targetItem = (loop: FlowLoop, target: LabelTarget): ItemKind | null => {
  switch (target) {
    case "item":
      return loop.kind;
    case "pull_request":
      return "pr";
    case "opened_issue":
      return "issue";
  }
};

/** Returns every label change of `loop` with its target, also the ones that no row shows. */
export const labelChanges = (
  loop: FlowLoop,
): ReadonlyArray<{ readonly target: LabelTarget; readonly change: LabelChange }> => [
  ...moments(loop),
  ...loop.effects.map(({ target, ...effect }) => ({ target, change: change(effect) })),
];

/**
 * Whether the canvas draws `loop`: it starts on a label, or changes one through `labels` or an
 * effect at any moment.
 */
export const drawsLabels = (loop: FlowLoop): boolean =>
  loop.label.length > 0 || labelChanges(loop).some(({ change }) => changesLabels(change));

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
