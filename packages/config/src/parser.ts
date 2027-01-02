import { checkRule, checkRules, type SupervisorRule } from "./rule.ts";
import { ToolRegistry, toolProblem, type Unregistered } from "./tool.ts";
import { toolFields } from "@usine/core/tool";
import type { ToolSpec } from "@usine/plugin/tool";
import {
  EffectRegistry,
  effectProblem,
  toolOrEffectProblem,
  effectEnvironment,
  effectTemplates,
  type PluginSettingsTable,
  type RegisteredEffects,
} from "./effect.ts";
import { CheckRunName } from "@usine/core/check-run";
import { catalog } from "@usine/agents/harness";
import { boardRepositories, loopProject, repositoryProject } from "./project/operations.ts";
import type { Project } from "./project/project.ts";
import { StepName } from "@usine/core/step";
import { TargetWorkers } from "@usine/core/worker";
import { CiPolicy } from "@usine/core/ci";
import { ApprovalRequirement, LoopGreenLabels, LoopName } from "@usine/core/loop";
import {
  ExpressionEngine,
  type ExpressionCheckError,
  type ExpressionError,
  Source,
} from "@usine/expression/expression-engine";
import {
  type Brand,
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
  Struct,
} from "effect";
import { splitMarkdown } from "./frontmatter.ts";
import { AgentFile } from "./agent.ts";
import { retiredEffort } from "./brain-form.ts";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import { ConfigFileError, InstancePath } from "./file.ts";
import { type Problem, problemsError } from "./problems.ts";
import {
  type ConfigWarning,
  UndeclaredLaneLabelWarning,
  UndeclaredTriggerLabelWarning,
  UndeclaredLabelChangeWarning,
} from "./instance/diagnostics.ts";
import { disjointLabelChanges } from "./checks.ts";
import {
  declaredLabelNames,
  LoopFile,
  WorkRepository,
  LoopLabels,
  loopPath,
  LoopApproval,
  LoopPriority,
  PromptTemplate,
} from "./loop.ts";
import { AgentPersona, AgentName, DecisionBrain } from "@usine/core/agent";
import { PluginName, type StreamName } from "@usine/core/plugin";
import type { StreamDescriptor } from "@usine/plugin/stream";
import {
  isBundledPlugin,
  MOVED_POLL_INTERVAL_MESSAGE,
  MOVED_WEBHOOKS_MESSAGE,
  type KnownPlugins,
  PluginCatalog,
  type PluginEntry,
  pluginEntryProblems,
} from "./plugin/plugin.ts";
import { pluginOfStream, StreamCatalog } from "./stream/catalog.ts";
import {
  AUTHORED_KEY_NAMES,
  type LoopKeyNames,
  STORED_KEY_NAMES,
  streamRules,
  unknownStreamProblem,
} from "./stream/rules.ts";
import { flatTrigger, StreamNameFromAlias, triggerCondition } from "./stream/trigger.ts";
import { UsineConfig } from "./factory.ts";
import { ValidSelector } from "./selector.ts";
import { optionsField, ModelId } from "@usine/core/agent/brain";
import { loopEnvironment } from "./payload-slices.ts";
import { parseYamlDocument } from "./yaml/document.ts";
import { writeYaml } from "./yaml/writer.ts";
import { loopReferenceFailure, type ReferenceIndex } from "./instance/references.ts";

const formatIssue = SchemaIssue.makeFormatterDefault();

// YAML reads an unquoted `if: true` as a boolean; it decodes to the same CEL literal.
const ConditionFromYaml = Schema.Union([Schema.String, Schema.Boolean])
  .annotate({
    message: "Expected a CEL expression. Quote the value so that YAML reads it as a string.",
  })
  .pipe(
    Schema.decodeTo(Source, {
      decode: SchemaGetter.transform((condition: string | boolean) => String(condition)),
      encode: SchemaGetter.transform((condition: string) => condition),
    }),
  );

// `label: name` reads as a one-name list, and a one-name list is written back as `label: name`.
const LabelsFromYaml = Schema.Union([Schema.String, Schema.Array(Schema.String)]).pipe(
  Schema.decodeTo(Schema.Array(Schema.String), {
    decode: SchemaGetter.transform((labels: string | ReadonlyArray<string>) =>
      Predicate.isString(labels) ? [labels] : labels,
    ),
    encode: SchemaGetter.transform((labels: ReadonlyArray<string>) =>
      labels.length === 1 && labels[0] !== undefined ? labels[0] : labels,
    ),
  }),
);

const TriggerFromYaml = flatTrigger({ if: ConditionFromYaml, label: LabelsFromYaml });

// `on_green.pull_request` is nested, so the YAML form of `labels` renames its keys in two levels.
const LoopLabelsFromYaml = LoopLabels.mapFields(
  Struct.assign({
    onGreen: Schema.OptionFromOptionalKey(
      LoopGreenLabels.pipe(Schema.encodeKeys({ pullRequest: "pull_request" })),
    ),
  }),
).pipe(
  Schema.encodeKeys({
    onStart: "on_start",
    onQuestion: "on_question",
    onBlocked: "on_blocked",
    onGreen: "on_green",
  }),
  Schema.decodeTo(
    Schema.toType(LoopLabels),
    SchemaTransformation.transform({
      decode: (fields) => LoopLabels.make(fields),
      encode: (labels) => ({ ...labels }),
    }),
  ),
);

class LoopFrontmatter extends Schema.Class<
  LoopFrontmatter,
  Brand.Brand<"@usine/config/parser/LoopFrontmatter">
>("@usine/config/LoopFrontmatter")(
  Schema.Struct({
    trigger: TriggerFromYaml,
    selector: Schema.OptionFromOptionalKey(ValidSelector),
    approval: LoopApproval.pipe(Schema.withDecodingDefaultKey(Effect.succeed("none"))),
    step: StepName.pipe(Schema.withDecodingDefaultKey(Effect.succeed("run"))),
    agent: AgentName,
    workers: Schema.OptionFromOptionalKey(TargetWorkers),
    item: LoopFile.fields.item,
    maxCycles: LoopFile.fields.maxCycles,
    permissions: LoopFile.fields.permissions,
    ci: Schema.OptionFromOptionalKey(
      CiPolicy.pipe(
        Schema.encodeKeys({
          fixLoop: "fix_loop",
          timeoutSeconds: "timeout_seconds",
        }),
      ),
    ),
    repository: Schema.OptionFromOptionalKey(WorkRepository),
    check: Schema.OptionFromOptionalKey(CheckRunName),
    labels: Schema.OptionFromOptionalKey(LoopLabelsFromYaml),
    ...toolFields,
    effects: LoopFile.fields.effects,
    outcomes: LoopFile.fields.outcomes,
    priority: Schema.OptionFromOptionalKey(LoopPriority),
  }).check(
    disjointLabelChanges("labels", {
      onStart: "on_start",
      onQuestion: "on_question",
      onBlocked: "on_blocked",
      onGreen: "on_green",
      pullRequest: "pull_request",
      outcomes: "outcomes",
    }),
  ),
) {}

/** The loop frontmatter keys whose snake_case form isn't the schema's field name. */
export const AUTHORED_LOOP_KEYS = { maxCycles: "max_cycles", toolBudget: "tool_budget" } as const;

const AuthoredLoopFrontmatter = LoopFrontmatter.pipe(Schema.encodeKeys(AUTHORED_LOOP_KEYS));

const jsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

/**
 * The form of a loop value: `authored` as a loop file's frontmatter, with snake_case keys, or
 * `stored` as the configuration store keeps it, with camelCase keys and encoded `Option` fields.
 */
export type LoopForm = "authored" | "stored";

/** Where a form of a loop value keeps the keys that earlier versions read. */
interface RetiredLoopKeys {
  /**
   * The key of the labels that proved a run's success. A loop that has it fails validation with
   * `RETIRED_OUTCOME_LABELS_MESSAGE`, unless it holds the empty list.
   */
  readonly outcomeLabels: string;
  /** The key of `on_green` in the `ci` settings. */
  readonly ciOnGreen: string;
  /** Returns the `ci` settings of loop `fields`, or `None`. */
  readonly ciSettings: (fields: Schema.JsonObject) => Option.Option<Schema.JsonObject>;
  /** Returns loop `fields` with `settings` as their `ci` settings. */
  readonly withCiSettings: (
    fields: Schema.JsonObject,
    settings: Schema.JsonObject,
  ) => Schema.JsonObject;
}

const jsonObjectAt = (fields: Schema.JsonObject, key: string) =>
  Object.hasOwn(fields, key) ? jsonObject(fields[key]) : Option.none();

const RETIRED_LOOP_KEYS = {
  authored: {
    outcomeLabels: "outcome_labels",
    ciOnGreen: "on_green",
    ciSettings: (fields) => jsonObjectAt(fields, "ci"),
    withCiSettings: (fields, settings) => ({ ...fields, ci: settings }),
  },
  stored: {
    outcomeLabels: "outcomeLabels",
    ciOnGreen: "onGreen",
    ciSettings: (fields) =>
      Option.flatMap(jsonObjectAt(fields, "ci"), (option) => jsonObjectAt(option, "value")),
    withCiSettings: (fields, settings) =>
      Option.match(jsonObjectAt(fields, "ci"), {
        onNone: () => fields,
        onSome: (option) => ({ ...fields, ci: { ...option, value: settings } }),
      }),
  },
} satisfies Record<LoopForm, RetiredLoopKeys>;

/** The validation message of a loop that still declares `outcome_labels`. */
export const RETIRED_OUTCOME_LABELS_MESSAGE =
  "outcome_labels was removed. Declare the loop's successful ends in labels.outcomes, each with its when text and label changes";

/**
 * Returns whether `fields` sets the retired outcome labels `key` to a value other than the empty
 * list, which earlier versions wrote for every loop that declared no outcome labels.
 */
const declaresRetiredOutcomeLabels = (fields: Schema.JsonObject, key: string): boolean => {
  const labels = fields[key];
  return Object.hasOwn(fields, key) && !(Array.isArray(labels) && labels.length === 0);
};

/**
 * Returns loop `fields` in `form` without the retired outcome labels when they hold the empty
 * list, or `None` when they don't.
 */
export const withoutEmptyOutcomeLabels = (
  fields: Schema.JsonObject,
  form: LoopForm,
): Option.Option<Schema.JsonObject> => {
  const key = RETIRED_LOOP_KEYS[form].outcomeLabels;
  return Object.hasOwn(fields, key) && !declaresRetiredOutcomeLabels(fields, key)
    ? Option.some(Struct.omit(fields, [key]))
    : Option.none();
};

/** The validation message of a loop that still declares `on_green` in its `ci` settings. */
export const RETIRED_CI_ON_GREEN_MESSAGE =
  "ci.on_green was removed. Declare the labels to change when CI passes in labels.on_green: add and remove change the item that started the run, and pull_request changes the pull request";

/** Returns whether the `ci` settings of loop `fields` in `form` declare `on_green`. */
const declaresCiOnGreen = (fields: Schema.JsonObject, form: LoopForm): boolean => {
  const keys = RETIRED_LOOP_KEYS[form];
  return Option.exists(keys.ciSettings(fields), (settings) =>
    Object.hasOwn(settings, keys.ciOnGreen),
  );
};

/**
 * Returns loop `fields` in `form` without the keys that earlier versions read and that
 * `retiredLoopKeys` reports, so that schema validation doesn't report them again.
 */
const withoutRetiredKeys = (fields: Schema.JsonObject, form: LoopForm): Schema.JsonObject => {
  const keys = RETIRED_LOOP_KEYS[form];
  const rest = Struct.omit(fields, [keys.outcomeLabels]);
  return Option.match(keys.ciSettings(rest), {
    onNone: () => rest,
    onSome: (settings) =>
      Object.hasOwn(settings, keys.ciOnGreen)
        ? keys.withCiSettings(rest, Struct.omit(settings, [keys.ciOnGreen]))
        : rest,
  });
};

const retiredKeyProblem = (
  file: InstancePath,
  path: ReadonlyArray<string>,
  message: string,
): ConfigFileError =>
  ConfigFileError.make({
    file,
    stage: "schema",
    expression: Option.none(),
    message,
    details: [{ path, message }],
  });

/**
 * Returns the problem of a loop value in `form` that still declares a key that earlier versions
 * read: outcome labels other than the empty list, or `on_green` in its `ci` settings. Returns
 * `None` without one.
 */
export const retiredLoopKeys = (
  file: InstancePath,
  value: Schema.Json,
  form: LoopForm,
): Option.Option<ConfigFileError> => {
  const keys = RETIRED_LOOP_KEYS[form];
  const fields = jsonObject(value);
  if (Option.isNone(fields)) return Option.none();
  if (declaresRetiredOutcomeLabels(fields.value, keys.outcomeLabels))
    return Option.some(
      retiredKeyProblem(file, [keys.outcomeLabels], RETIRED_OUTCOME_LABELS_MESSAGE),
    );
  return declaresCiOnGreen(fields.value, form)
    ? Option.some(retiredKeyProblem(file, ["ci", keys.ciOnGreen], RETIRED_CI_ON_GREEN_MESSAGE))
    : Option.none();
};

class AgentFrontmatter extends Schema.Class<
  AgentFrontmatter,
  Brand.Brand<"@usine/config/parser/AgentFrontmatter">
>("@usine/config/AgentFrontmatter")({
  harness: catalog.harness,
  model: ModelId,
  options: optionsField,
  decision: Schema.OptionFromOptionalKey(DecisionBrain),
  workers: Schema.OptionFromOptionalKey(TargetWorkers),
}) {}

/**
 * The keys that earlier versions read in agent frontmatter and in the `settings` block of
 * `usine.yaml`. Parsing drops them and logs a warning.
 */
export const REMOVED_KEYS = ["coordinator", "parent_model", "parent_effort"] as const;

/** Returns `fields` without `REMOVED_KEYS`, and logs the keys it drops from `file`. */
const dropRemovedKeys = Effect.fnUntraced(function* (file: InstancePath, fields: Schema.Json) {
  const object = jsonObject(fields);
  if (Option.isNone(object)) return fields;
  const removed = REMOVED_KEYS.filter((key) => Object.hasOwn(object.value, key));
  if (removed.length === 0) return fields;
  yield* Effect.logWarning("Ignored keys that usine doesn't read; remove them from the file", {
    file,
    keys: removed,
  });
  return Struct.omit(object.value, removed);
});

/**
 * Returns authored loop `fields` without an empty `outcome_labels`, which earlier versions exported
 * for every loop, and logs the key it drops from `file`.
 */
const dropEmptyOutcomeLabels = Effect.fnUntraced(function* (
  file: InstancePath,
  fields: Schema.Json,
) {
  const dropped = Option.flatMap(jsonObject(fields), (object) =>
    withoutEmptyOutcomeLabels(object, "authored"),
  );
  if (Option.isNone(dropped)) return fields;
  yield* Effect.logWarning("Ignored keys that usine doesn't read; remove them from the file", {
    file,
    keys: [RETIRED_LOOP_KEYS.authored.outcomeLabels],
  });
  return dropped.value;
});

/** Writes `frontmatter` as YAML between `---` lines, followed by the Markdown `body`. */
const markdownFile = (frontmatter: Schema.Json, body: string): string =>
  `---\n${writeYaml(frontmatter)}---\n${body}`;

/**
 * Serializes `agent` as YAML frontmatter and a Markdown persona, with snake_case keys. The name
 * remains in the filename.
 */
export const formatAgent = (agent: AgentFile): string =>
  markdownFile(
    // The value is already validated.
    // @effect-diagnostics-next-line schemaSync:off
    Schema.encodeSync(AgentFrontmatter)(AgentFrontmatter.make(agent)),
    agent.persona,
  );

/**
 * Serializes `loop` as YAML frontmatter and a Markdown prompt, with snake_case keys. The name
 * remains in the filename.
 */
export const formatLoop = (loop: LoopFile): string =>
  markdownFile(
    // The value is already validated.
    // @effect-diagnostics-next-line schemaSync:off
    Schema.encodeSync(AuthoredLoopFrontmatter)(LoopFrontmatter.make(loop)),
    loop.body,
  );

const StoredLoopFields = Schema.toCodecJson(Schema.Struct(LoopFile.fields));
const AuthoredLoopFields = Schema.Struct(LoopFrontmatter.fields).pipe(
  Schema.encodeKeys(AUTHORED_LOOP_KEYS),
);

/**
 * Formats a stored loop `value` like `formatLoop`, without the rules that relate its fields, and
 * writes back the keys that earlier versions read: `outcome_labels`, and `on_green` in the `ci`
 * settings. Returns `None` when a field doesn't decode.
 */
export const formatStoredLoop = (value: Schema.Json): Option.Option<string> =>
  Option.gen(function* () {
    const fields = yield* jsonObject(value);
    const {
      name: _name,
      body,
      ...loop
    } = yield* Schema.decodeOption(StoredLoopFields)(withoutRetiredKeys(fields, "stored"), {
      onExcessProperty: "error",
    });
    const frontmatter = yield* Option.flatMap(
      Schema.encodeUnknownOption(AuthoredLoopFields)(loop),
      jsonObject,
    );
    const { authored, stored } = RETIRED_LOOP_KEYS;
    const outcomeLabels = fields[stored.outcomeLabels];
    const withOutcomeLabels =
      outcomeLabels === undefined
        ? frontmatter
        : { ...frontmatter, [authored.outcomeLabels]: outcomeLabels };
    const onGreen = Option.flatMap(stored.ciSettings(fields), (settings) =>
      Option.fromUndefinedOr(settings[stored.ciOnGreen]),
    );
    const ci = authored.ciSettings(withOutcomeLabels);
    const written =
      Option.isSome(onGreen) && Option.isSome(ci)
        ? authored.withCiSettings(withOutcomeLabels, {
            ...ci.value,
            [authored.ciOnGreen]: onGreen.value,
          })
        : withOutcomeLabels;
    return markdownFile(written, body);
  });

interface Interpolation {
  readonly source: Source;
  readonly start: number;
  readonly end: number;
}

const schemaError = (file: InstancePath, error: Schema.SchemaError): ConfigFileError =>
  ConfigFileError.fromSchema(file, error);

const decodeJson = Schema.decodeUnknownEffect(Schema.Json);

const parseYaml = (
  file: InstancePath,
  source: string,
): Effect.Effect<Schema.Json, ConfigFileError> =>
  Effect.gen(function* () {
    const document = yield* parseYamlDocument(file, source);
    return yield* decodeJson(document.toJS()).pipe(
      Effect.mapError((error) =>
        ConfigFileError.make({
          file,
          stage: "yaml",
          expression: Option.none(),
          message: formatIssue(error.issue),
        }),
      ),
    );
  });

const expressionError = (
  file: InstancePath,
  error: ExpressionError,
  path: ReadonlyArray<string | number>,
): ConfigFileError => {
  const detail: Problem = {
    path,
    message: error.message,
    expression: error.source,
  };
  const positioned =
    error._tag === "ExpressionCheckError" && Option.isSome(error.position)
      ? { ...detail, position: error.position.value }
      : detail;
  return ConfigFileError.make({
    file,
    stage: "expression",
    expression: Option.some(error.source),
    message: error.message,
    details: [positioned],
  });
};

const markdownName = (file: InstancePath): Effect.Effect<string, ConfigFileError> => {
  const basename = file.slice(file.lastIndexOf("/") + 1);
  if (!basename.endsWith(".md")) {
    return ConfigFileError.make({
      file,
      stage: "schema",
      expression: Option.none(),
      message: "Expected a .md filename",
    });
  }
  return Effect.succeed(basename.slice(0, -3));
};

const loopName = (file: InstancePath): Effect.Effect<LoopName, ConfigFileError> =>
  markdownName(file).pipe(
    Effect.flatMap((name) =>
      Schema.decodeEffect(LoopFile.fields.name)(
        file.startsWith("projects/")
          ? `${file.split("/")[1]}/${name}`
          : file.startsWith("loops/")
            ? file.slice(6, -3)
            : name,
      ).pipe(Effect.mapError((error) => schemaError(file, error))),
    ),
  );

const agentName = (file: InstancePath): Effect.Effect<AgentName, ConfigFileError> =>
  markdownName(file).pipe(
    Effect.flatMap((name) =>
      Schema.decodeEffect(AgentName)(name).pipe(
        Effect.mapError((error) => schemaError(file, error)),
      ),
    ),
  );

export const interpolations = (
  file: InstancePath,
  body: string,
  path: ReadonlyArray<string | number> = ["body"],
) => {
  const subject = path[0] === "body" ? "prompt" : "effect template";
  const expressions: Array<Interpolation> = [];
  const problems: Array<ConfigFileError> = [];
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf("{{", cursor);
    if (start < 0) break;
    const end = body.indexOf("}}", start + 2);
    if (end < 0) {
      const message = `The ${subject} has an unclosed {{ at character ${start}. Close it with }}.`;
      problems.push(
        ConfigFileError.make({
          file,
          stage: "expression",
          expression: Option.none(),
          message,
          details: [{ path, message }],
        }),
      );
      break;
    }
    const parsed = Schema.decodeResult(Source)(body.slice(start + 2, end).trim());
    if (Result.isSuccess(parsed)) expressions.push({ source: parsed.success, start, end: end + 2 });
    else {
      const message = `The ${subject} has an empty expression at character ${start}. Add an expression between {{ and }}.`;
      problems.push(
        ConfigFileError.make({
          file,
          stage: "expression",
          expression: Option.none(),
          message,
          details: [{ path, message }],
        }),
      );
    }
    cursor = end + 2;
  }
  return { expressions, problems };
};

const expressionFailures = (file: InstancePath, failures: Arr.NonEmptyArray<ConfigFileError>) =>
  ConfigFileError.make({
    file,
    stage: "expression",
    expression: failures[0].expression,
    message: failures.map(({ message }) => message).join("\n"),
    details: failures.flatMap(
      (failure) => failure.details ?? [{ path: ["body"], message: failure.message }],
    ),
  });

const unknownStreamError = (
  file: InstancePath,
  streams: StreamCatalog["Service"],
  stream: StreamName,
) => problemsError(file, [unknownStreamProblem(stream, streams.streams)]);

/** Returns the descriptor of `stream`, or fails at `trigger.on` when it isn't registered. */
const streamDescriptor = (
  streams: StreamCatalog["Service"],
  file: InstancePath,
  stream: StreamName,
): Effect.Effect<StreamDescriptor, ConfigFileError> =>
  Effect.fromOption(streams.get(stream), () => unknownStreamError(file, streams, stream));

/**
 * Checks a loop that decoded against the descriptor of its stream, and returns it with its
 * trigger's settings as the descriptor encodes them. `keys` names its fields in reported paths.
 */
const checkStream = (
  file: InstancePath,
  loop: LoopFile,
  descriptor: StreamDescriptor,
  keys: LoopKeyNames,
): Result.Result<LoopFile, ConfigFileError> =>
  streamRules(loop, descriptor, keys).pipe(
    Result.mapError((problems) => problemsError(file, problems)),
  );

const decodeStreamName = Schema.decodeUnknownOption(
  Schema.Struct({ trigger: Schema.Struct({ on: StreamNameFromAlias }) }),
);

const render = (
  engine: ExpressionEngine["Service"],
  streams: StreamCatalog["Service"],
  loop: LoopFile,
  context: Schema.JsonObject,
): Effect.Effect<string, ConfigFileError> => {
  const file = loopPath(loop.name);
  return Effect.gen(function* () {
    const environment = loopEnvironment(
      (yield* streamDescriptor(streams, file, loop.trigger.on)).environment,
    );
    const { expressions, problems } = interpolations(file, loop.body);
    if (Arr.isArrayNonEmpty(problems)) return yield* expressionFailures(file, problems);
    const rendered = yield* Effect.forEach(expressions, (expression) =>
      engine.evaluateScalar(expression.source, environment, context).pipe(
        Effect.mapBoth({
          onFailure: (error) => expressionError(file, error, ["body"]),
          onSuccess: (value) => ({ expression, value }),
        }),
      ),
    );
    let output = "";
    let cursor = 0;
    for (const { expression, value } of rendered) {
      output += loop.body.slice(cursor, expression.start);
      output += String(value);
      cursor = expression.end;
    }
    return output + loop.body.slice(cursor);
  });
};

/** The validation message of a `usine.yaml` that still declares labels for the whole instance. */
export const INSTANCE_LABELS_MESSAGE =
  "The top-level labels key was removed. Declare each label in a project, under labels next to its lanes; usine creates it in that project's repositories";

/** The validation message of a version 1 `usine.yaml` that declares labels. */
export const VERSION_1_LABELS_MESSAGE =
  "A version 1 file has no projects, and a label belongs to a project. Remove the top-level labels key, import the folder, which converts each repository to a project, then declare each label in its project";

/** Fails at `path` of `file` with `message`, a key that moved to another place. */
const movedKey = (file: InstancePath, path: ReadonlyArray<string>, message: string) =>
  problemsError(file, [{ path, message }]);

/**
 * Returns the problem of the first key of `fields` that moved, `settings.poll_interval` or a
 * top-level `webhooks`, or `None`.
 */
const movedKeys = (file: InstancePath, fields: Schema.JsonObject) => {
  if (Object.hasOwn(fields, "webhooks"))
    return Option.some(movedKey(file, ["webhooks"], MOVED_WEBHOOKS_MESSAGE));
  const settings = jsonObject(fields.settings);
  return Option.exists(settings, (value) => Object.hasOwn(value, "poll_interval"))
    ? Option.some(movedKey(file, ["settings", "poll_interval"], MOVED_POLL_INTERVAL_MESSAGE))
    : Option.none();
};

/** Fails with the problems of `config`'s plugin entries that `catalog` finds, at their paths. */
const checkPluginEntries = (
  file: InstancePath,
  catalog: KnownPlugins,
  config: UsineConfig,
): Effect.Effect<UsineConfig, ConfigFileError> => {
  const problems = Object.entries(config.plugins).flatMap(([name, entry]) =>
    pluginEntryProblems(catalog, PluginName.make(name), entry).map(
      ({ path, message }): Problem => ({ path: ["plugins", name, ...path], message }),
    ),
  );
  return Arr.isArrayNonEmpty(problems)
    ? Effect.fail(problemsError(file, problems))
    : Effect.succeed(config);
};

const makeParseUsineYaml = (
  catalog: KnownPlugins,
  streams: StreamCatalog["Service"],
  engine: ExpressionEngine["Service"],
) =>
  Effect.fn("ConfigParser.parseUsineYaml")(
    (file: InstancePath, source: string): Effect.Effect<UsineConfig, ConfigFileError> =>
      Effect.gen(function* () {
        const yaml = yield* parseYaml(file, source);
        const fields = jsonObject(yaml);
        // An empty list, which earlier versions exported, declares nothing and is dropped.
        const declared = Option.flatMap(fields, ({ labels }) => Option.fromUndefinedOr(labels));
        if (Option.exists(declared, (labels) => !Array.isArray(labels) || labels.length > 0)) {
          const message = Option.exists(fields, ({ version }) => version === 1)
            ? VERSION_1_LABELS_MESSAGE
            : INSTANCE_LABELS_MESSAGE;
          return yield* ConfigFileError.make({
            file,
            stage: "schema",
            expression: Option.none(),
            message,
            details: [{ path: ["labels"], message }],
          });
        }
        const moved = Option.flatMap(fields, (value) => movedKeys(file, value));
        if (Option.isSome(moved)) return yield* moved.value;
        const retired = retiredEffort(file, "settings", yaml);
        if (Option.isSome(retired)) return yield* retired.value;
        const withoutLabels = Option.map(fields, ({ labels: _labels, ...rest }) => rest);
        const settings = Option.flatMap(withoutLabels, (value) =>
          Option.fromUndefinedOr(value.settings),
        );
        const config = Option.isNone(withoutLabels)
          ? yaml
          : Option.isSome(settings)
            ? { ...withoutLabels.value, settings: yield* dropRemovedKeys(file, settings.value) }
            : withoutLabels.value;
        const decoded = yield* Schema.decodeUnknownEffect(UsineConfig)(config, {
          onExcessProperty: "error",
          errors: "all",
        }).pipe(Effect.mapError((error) => schemaError(file, error)));
        yield* checkRules(file, decoded.rules, streams, engine);
        return yield* checkPluginEntries(file, catalog, decoded);
      }),
  );

/**
 * Parses Markdown `source`, deriving the agent name from `file`. Rejects invalid frontmatter,
 * unknown keys other than `REMOVED_KEYS`, and an empty persona with `ConfigFileError`.
 */
export const parseAgentFile = Effect.fn("ConfigParser.parseAgentFile")(
  (file: InstancePath, source: string): Effect.Effect<AgentFile, ConfigFileError> =>
    Effect.gen(function* () {
      const name = yield* agentName(file);
      const markdown = yield* splitMarkdown(file, source);
      const authored = yield* parseYaml(file, markdown.yaml);
      const yaml = yield* dropRemovedKeys(file, authored);
      const retired = retiredEffort(file, "agent", yaml);
      if (Option.isSome(retired)) return yield* retired.value;
      const frontmatter = yield* Schema.decodeUnknownEffect(AgentFrontmatter)(yaml, {
        onExcessProperty: "error",
        errors: "all",
      }).pipe(Effect.mapError((error) => schemaError(file, error)));
      const persona = yield* Schema.decodeEffect(AgentPersona)(markdown.body).pipe(
        Effect.mapError((error) => schemaError(file, error)),
      );
      return AgentFile.make({ name, ...frontmatter, persona });
    }),
);

/**
 * Parses Markdown `source` for a loop draft, deriving its name from `file`. Checks frontmatter and
 * a nonblank prompt but leaves CEL expressions and references unchecked; parse failures return
 * `ConfigFileError`.
 */
export const parseLoopDraft = (file: InstancePath, source: string) =>
  Effect.gen(function* () {
    const name = yield* loopName(file);
    const markdown = yield* splitMarkdown(file, source);
    const authored = yield* parseYaml(file, markdown.yaml);
    const yaml = yield* dropEmptyOutcomeLabels(file, authored);
    const retired = retiredLoopKeys(file, yaml, "authored");
    if (Option.isSome(retired)) return yield* retired.value;
    const frontmatter = yield* Schema.decodeUnknownEffect(AuthoredLoopFrontmatter)(yaml, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(Effect.mapError((error) => schemaError(file, error)));
    const body = yield* Schema.decodeEffect(PromptTemplate)(markdown.body).pipe(
      Effect.mapError((error) => {
        const failure = schemaError(file, error);
        return ConfigFileError.make({
          ...failure,
          message: failure.message,
          details: [{ path: ["body"], message: failure.message }],
        });
      }),
    );
    return LoopFile.make({ name, ...frontmatter, body });
  });

const checkExpressions = (
  engine: ExpressionEngine["Service"],
  file: InstancePath,
  descriptor: Option.Option<StreamDescriptor>,
  condition: Option.Option<Source>,
  body: Option.Option<PromptTemplate>,
  priority: Option.Option<LoopPriority>,
  approval: Option.Option<LoopApproval>,
  repository: Option.Option<typeof WorkRepository.Type>,
  effects: LoopFile["effects"],
  registry: RegisteredEffects,
) =>
  Effect.gen(function* () {
    const failures: Array<ConfigFileError> = [];
    const prompt = Option.isNone(body)
      ? { expressions: [], problems: [] }
      : interpolations(file, body.value);
    failures.push(...prompt.problems);
    if (Option.isNone(descriptor)) return failures;
    const environment = loopEnvironment(descriptor.value.environment);
    if (Option.isSome(condition)) {
      const checked = yield* engine.checkBoolean(condition.value, environment).pipe(Effect.result);
      if (Result.isFailure(checked))
        failures.push(expressionError(file, checked.failure, ["trigger", "if"]));
    }
    if (Option.isSome(repository) && !Predicate.isString(repository.value)) {
      const checked = yield* engine
        .checkScalar(repository.value.expression, environment)
        .pipe(Effect.result);
      if (Result.isFailure(checked))
        failures.push(expressionError(file, checked.failure, ["repository", "expression"]));
    }
    if (Option.isSome(priority) && Predicate.isString(priority.value)) {
      const checked = yield* engine.checkInteger(priority.value, environment).pipe(Effect.result);
      if (Result.isFailure(checked))
        failures.push(expressionError(file, checked.failure, ["priority"]));
    }
    if (Option.isSome(approval) && !Schema.is(ApprovalRequirement)(approval.value)) {
      const checked = yield* engine.checkBoolean(approval.value, environment).pipe(Effect.result);
      if (Result.isFailure(checked))
        failures.push(expressionError(file, checked.failure, ["approval"]));
    }
    for (const [index, entry] of effects.entries()) {
      if (registry.specs.find((spec) => spec.name === entry.use)?.templated !== true) continue;
      const environment = effectEnvironment(descriptor.value.environment, entry.on);
      for (const { text, path } of effectTemplates(entry.with, ["effects", index, "with"])) {
        const { expressions, problems } = interpolations(file, text, path);
        failures.push(...problems);
        for (const { source } of expressions) {
          const checked = yield* engine.checkScalar(source, environment).pipe(Effect.result);
          if (Result.isFailure(checked))
            failures.push(expressionError(file, checked.failure, path));
        }
      }
    }
    for (const { source } of prompt.expressions) {
      const checked = yield* engine.checkScalar(source, environment).pipe(Effect.result);
      if (Result.isFailure(checked))
        failures.push(expressionError(file, checked.failure, ["body"]));
    }
    return failures;
  });

const LoopJson = Schema.toCodecJson(LoopFile);
const LoopText = Schema.Struct({
  frontmatter: AuthoredLoopFrontmatter,
  name: LoopFile.fields.name,
  body: PromptTemplate,
});

const makeCheckLoopDraft = (
  tools: ReadonlyArray<ToolSpec>,
  effects: RegisteredEffects,
  engine: ExpressionEngine["Service"],
  streams: StreamCatalog["Service"],
) =>
  Effect.fn("ConfigParser.checkLoopDraft")(function* (
    file: InstancePath,
    input: { readonly text: string } | { readonly value: Schema.Json },
    references: Option.Option<ReferenceIndex>,
  ) {
    yield* Effect.annotateCurrentSpan({ file });
    const authored = "text" in input;
    const { value, parsed } = yield* authored
      ? Effect.gen(function* () {
          const markdown = yield* splitMarkdown(file, input.text);
          const yaml = yield* parseYaml(file, markdown.yaml);
          const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(yaml).pipe(
            Effect.mapError((error) => schemaError(file, error)),
          );

          const parsed = Schema.decodeUnknownResult(LoopText)(
            {
              frontmatter: withoutRetiredKeys(fields, "authored"),
              name: yield* loopName(file),
              body: markdown.body,
            },
            { errors: "all", onExcessProperty: "error" },
          ).pipe(
            Result.map(({ frontmatter, ...rest }) => LoopFile.make({ ...frontmatter, ...rest })),
            Result.mapError((error) => {
              const failure = schemaError(file, error);
              return ConfigFileError.make({
                ...failure,
                message: failure.message,
                details: (failure.details ?? []).map((detail) => ({
                  ...detail,
                  path: detail.path[0] === "frontmatter" ? detail.path.slice(1) : detail.path,
                })),
              });
            }),
          );
          return { value: { ...fields, body: markdown.body }, parsed };
        })
      : Effect.succeed({
          value: input.value,
          parsed: Schema.decodeResult(LoopJson)(
            Option.match(jsonObject(input.value), {
              onNone: () => input.value,
              onSome: (fields) => withoutRetiredKeys(fields, "stored"),
            }),
            { errors: "all", onExcessProperty: "error" },
          ).pipe(Result.mapError((error) => schemaError(file, error))),
        });
    const problems: Array<ConfigFileError> = [
      ...Option.toArray(retiredLoopKeys(file, value, authored ? "authored" : "stored")),
      ...(Result.isFailure(parsed) ? [parsed.failure] : []),
    ];
    if (!authored) {
      const named = Schema.decodeUnknownOption(Schema.Struct({ name: LoopFile.fields.name }))(
        value,
      );
      if (Option.isSome(named) && named.value.name !== (yield* loopName(file))) {
        const message = "Entity identifier does not match its name";
        problems.push(
          ConfigFileError.make({
            file,
            stage: "schema",
            expression: Option.none(),
            message,
            details: [{ path: ["name"], message }],
          }),
        );
      }
    }
    const stream = Option.map(decodeStreamName(value), ({ trigger }) => trigger.on);
    const descriptor = Option.flatMap(stream, streams.get);
    if (Option.isSome(stream) && Option.isNone(descriptor))
      problems.push(unknownStreamError(file, streams, stream.value));
    const checked = Result.isSuccess(parsed)
      ? Option.map(descriptor, (found) =>
          checkStream(
            file,
            parsed.success,
            found,
            authored ? AUTHORED_KEY_NAMES : STORED_KEY_NAMES,
          ),
        )
      : Option.none();
    if (Option.isSome(checked) && Result.isFailure(checked.value))
      problems.push(checked.value.failure);
    if (Result.isSuccess(parsed)) {
      const plugins = Option.getOrUndefined(references)?.plugins;
      problems.push(
        ...Option.toArray(toolProblem(tools, file, parsed.success)),
        ...Option.toArray(
          effectProblem(
            effects,
            file,
            parsed.success,
            plugins === undefined
              ? undefined
              : Object.fromEntries(
                  Object.entries(plugins).map(([name, value]) => [name, value.settings]),
                ),
          ),
        ),
      );
    }
    const condition = Schema.decodeUnknownOption(
      Schema.Struct({ trigger: Schema.Struct({ if: authored ? ConditionFromYaml : Source }) }),
    )(value);
    const body = Schema.decodeUnknownOption(Schema.Struct({ body: PromptTemplate }))(value);
    const priority = Schema.decodeUnknownOption(
      Schema.Struct({
        priority: authored
          ? LoopFrontmatter.fields.priority
          : Schema.toCodecJson(LoopFile.fields.priority),
      }),
    )(value);
    const approval = Schema.decodeUnknownOption(Schema.Struct({ approval: LoopApproval }))(value);
    problems.push(
      ...(yield* checkExpressions(
        engine,
        file,
        descriptor,
        Option.map(condition, ({ trigger }) => trigger.if),
        Option.map(body, ({ body }) => body),
        Option.flatMap(priority, ({ priority }) => priority),
        Option.map(approval, ({ approval }) => approval),
        Result.isSuccess(parsed) ? parsed.success.repository : Option.none(),
        Result.isSuccess(parsed) ? parsed.success.effects : [],
        effects,
      )),
    );
    const agent = Schema.decodeUnknownOption(Schema.Struct({ agent: AgentName }))(value);
    const workers = Schema.decodeUnknownOption(
      Schema.Struct({ workers: LoopFrontmatter.fields.workers }),
    )(value);
    const selectorField = authored
      ? LoopFrontmatter.fields.selector
      : Schema.toCodecJson(LoopFile.fields.selector);
    const selector = Schema.decodeUnknownOption(Schema.Struct({ selector: selectorField }))(value);
    const reference = Option.flatMap(references, (index) =>
      loopReferenceFailure(
        file,
        {
          agent: Option.getOrUndefined(Option.map(agent, ({ agent }) => agent)),
          trigger: Result.isSuccess(parsed) ? parsed.success.trigger : undefined,
          selector: Option.flatMap(selector, ({ selector }) => selector),
          workers: Option.flatMap(workers, ({ workers }) => workers),
        },
        index,
      ),
    );
    if (Option.isSome(reference)) problems.push(reference.value);
    yield* Effect.logDebug("Checked independent loop fields", { file, problems: problems.length });
    return { loop: Option.flatMap(checked, Result.getSuccess), problems };
  });

const makeParseLoopFile = (
  tools: ReadonlyArray<ToolSpec>,
  effects: RegisteredEffects,
  engine: ExpressionEngine["Service"],
  streams: StreamCatalog["Service"],
) =>
  Effect.fn("ConfigParser.parseLoopFile")(
    (file: InstancePath, source: string): Effect.Effect<LoopFile, ConfigFileError> =>
      Effect.gen(function* () {
        const draft = yield* parseLoopDraft(file, source);
        const invalid = toolOrEffectProblem(tools, effects, file, draft);
        if (Option.isSome(invalid)) return yield* invalid.value;
        const descriptor = yield* streamDescriptor(streams, file, draft.trigger.on);
        const loop = yield* Effect.fromResult(
          checkStream(file, draft, descriptor, AUTHORED_KEY_NAMES),
        );
        const failures = yield* checkExpressions(
          engine,
          file,
          Option.some(descriptor),
          triggerCondition(loop.trigger),
          Option.some(loop.body),
          loop.priority,
          Option.some(loop.approval),
          loop.repository,
          loop.effects,
          effects,
        );
        if (Arr.isArrayNonEmpty(failures)) return yield* expressionFailures(file, failures);
        return loop;
      }),
  );

const decodeLabelName = Schema.decodeUnknownOption(GitHubLabelName);

const makeConfigWarnings = (engine: ExpressionEngine["Service"]) =>
  Effect.fn("ConfigParser.configWarnings")(function* (
    config: UsineConfig,
    loops: ReadonlyArray<LoopFile>,
  ) {
    const warnings: Array<ConfigWarning> = [];
    const declaredBy = (project: Option.Option<Project>): ReadonlySet<string> =>
      new Set(
        Option.match(project, {
          onNone: () => [],
          onSome: ({ labels }) => labels.map(({ name }) => canonicalLabelName(name)),
        }),
      );
    for (const repository of boardRepositories(config)) {
      const declared = declaredBy(repositoryProject(config, repository.name));
      for (const lane of repository.lanes) {
        for (const source of lane.sources) {
          if ("label" in source && !declared.has(canonicalLabelName(source.label))) {
            warnings.push(
              UndeclaredLaneLabelWarning.make({
                repository: repository.name,
                lane: lane.name,
                label: source.label,
              }),
            );
          }
        }
      }
    }
    for (const loop of loops) {
      const declared = declaredBy(loopProject(config, loop.name));
      const condition = triggerCondition(loop.trigger);
      const literals = Option.isSome(condition)
        ? yield* engine.relatedStringLiterals(condition.value, ["item", "labels"])
        : [];
      const undeclared = new Map<string, GitHubLabelName>();
      for (const label of [
        ...loop.trigger.label,
        ...loop.trigger.without,
        ...Arr.getSomes(literals.map((literal) => decodeLabelName(literal))),
      ]) {
        const canonical = canonicalLabelName(label);
        if (!declared.has(canonical) && !undeclared.has(canonical))
          undeclared.set(canonical, label);
      }
      for (const label of undeclared.values()) {
        warnings.push(UndeclaredTriggerLabelWarning.make({ loop: loop.name, label }));
      }
      for (const label of declaredLabelNames(loop.labels, loop.effects)) {
        if (!declared.has(canonicalLabelName(label))) {
          warnings.push(UndeclaredLabelChangeWarning.make({ loop: loop.name, label }));
        }
      }
    }
    return warnings;
  });

/** The service that parses instance file contents and checks their CEL expressions. */
export class ConfigParser extends Context.Service<
  ConfigParser,
  {
    /**
     * Parses `usine.yaml` contents; `file` is used only in diagnostics. Refuses the keys that
     * moved, `settings.poll_interval` and a top-level `webhooks`, and checks each plugin's entry
     * against the manifest that the `PluginCatalog` holds, at `plugins.<name>.<path>`.
     */
    readonly parseUsineYaml: (
      file: InstancePath,
      source: string,
    ) => Effect.Effect<UsineConfig, ConfigFileError>;
    /** Checks the stream and the condition of `rule`, at paths inside the rule. */
    readonly checkRule: (
      file: InstancePath,
      rule: SupervisorRule,
    ) => Effect.Effect<void, ConfigFileError>;
    /** Returns the problems of the entry of the plugin `name`, at paths inside the entry. */
    readonly pluginEntryProblems: (name: PluginName, entry: PluginEntry) => ReadonlyArray<Problem>;
    /** Whether the plugin `name` ships with the server, loaded or not. */
    readonly isBundled: (name: PluginName) => boolean;
    /** Parses an agent file, taking the agent name from `file`. */
    readonly parseAgentFile: (
      file: InstancePath,
      source: string,
    ) => Effect.Effect<AgentFile, ConfigFileError>;
    /**
     * Parses a loop file, checks it against the descriptor of its stream, and checks its `if` and
     * prompt expressions, taking the loop name from `file`. A stream that isn't registered fails
     * at `trigger.on`.
     */
    readonly parseLoopFile: (
      file: InstancePath,
      source: string,
    ) => Effect.Effect<LoopFile, ConfigFileError>;
    /** Whether the stored loop can declare label changes. */
    readonly allowsLabelChanges: (value: Schema.Json) => boolean;
    /**
     * Checks Markdown `input.text` or JSON `input.value` for `file`, collecting independent
     * schema, stream, CEL, template, and reference problems. `references` supplies known names; `None`
     * skips reference checks. A parsed loop can coexist with problems; syntax failures use the
     * error channel.
     */
    readonly checkLoopDraft: (
      file: InstancePath,
      input: { readonly text: string } | { readonly value: Schema.Json },
      references: Option.Option<ReferenceIndex>,
    ) => Effect.Effect<
      { readonly loop: Option.Option<LoopFile>; readonly problems: ReadonlyArray<ConfigFileError> },
      ConfigFileError
    >;
    /**
     * Returns warnings for labels that board lanes, loop triggers, or loop label changes use and
     * the project of the lane or loop doesn't declare. A loop or repository in no project has no
     * declared labels.
     */
    readonly configWarnings: (
      config: UsineConfig,
      loops: ReadonlyArray<LoopFile>,
    ) => Effect.Effect<ReadonlyArray<ConfigWarning>, ExpressionCheckError>;
    /** Returns the problem of the tools or effects of `loop`, given each plugin's `settings`. */
    readonly invalidEffects: (
      file: InstancePath,
      loop: LoopFile,
      settings: PluginSettingsTable,
      unregistered?: Unregistered,
    ) => Option.Option<ConfigFileError>;
    /**
     * Returns the problem of a loop `value`, in either form, whose `trigger.on` names no
     * registered stream, or `None`.
     */
    readonly unknownStream: (
      file: InstancePath,
      value: Schema.Json,
    ) => Option.Option<ConfigFileError>;
    /**
     * Returns the problem of a loop or rule `value`, in either form, whose `trigger.on` names a stream
     * of a plugin that isn't loaded, or `None`: a plugin that ships with the server or one of
     * `declared`, which the configuration has an entry for. Any other unregistered stream returns
     * `None`, so that validation refuses it.
     */
    readonly unloadedStream: (
      file: InstancePath,
      value: Schema.Json,
      declared: ReadonlySet<string>,
    ) => Option.Option<ConfigFileError>;
    /**
     * Evaluates the loop's `{{ ... }}` expressions with `context.item` as the trigger payload and
     * `context.repo` as the repository.
     */
    readonly renderPrompt: (
      loop: LoopFile,
      context: Schema.JsonObject,
    ) => Effect.Effect<string, ConfigFileError>;
  }
>()("@usine/config/parser/ConfigParser") {
  /**
   * Provides a parser using `ExpressionEngine` for CEL checks and prompt evaluation,
   * `StreamCatalog` for the streams that loops listen to, and `PluginCatalog` for the settings
   * and secrets of the plugins' entries.
   */
  static readonly layer = Layer.effect(
    ConfigParser,
    Effect.gen(function* () {
      const engine = yield* ExpressionEngine;
      const streams = yield* StreamCatalog;
      const plugins = yield* PluginCatalog;
      const effects = yield* EffectRegistry;
      const tools = yield* ToolRegistry;
      return makeConfigParser(engine, streams, plugins, effects, tools);
    }),
  );
}

/** Builds the parser from an explicit expression engine and stream catalog without a layer. */
export const makeConfigParser = (
  engine: ExpressionEngine["Service"],
  streams: StreamCatalog["Service"],
  plugins: KnownPlugins = PluginCatalog.defaultValue(),
  effects: RegisteredEffects = { specs: [] },
  tools: ReadonlyArray<ToolSpec> = [],
): ConfigParser["Service"] => ({
  configWarnings: makeConfigWarnings(engine),
  checkLoopDraft: makeCheckLoopDraft(tools, effects, engine, streams),
  parseUsineYaml: makeParseUsineYaml(plugins, streams, engine),
  checkRule: (file, rule) => checkRule(file, rule, streams, engine),
  pluginEntryProblems: (name, entry) => pluginEntryProblems(plugins, name, entry),
  isBundled: (name) => isBundledPlugin(plugins, name),
  parseAgentFile,
  parseLoopFile: makeParseLoopFile(tools, effects, engine, streams),
  invalidEffects: (file, loop, settings, unregistered) =>
    toolOrEffectProblem(tools, effects, file, loop, settings, unregistered),
  allowsLabelChanges: (value) =>
    Option.exists(
      Option.flatMap(decodeStreamName(value), ({ trigger }) => streams.get(trigger.on)),
      (descriptor) => descriptor.loopKeys.includes("labels"),
    ),
  unknownStream: (file, value) =>
    Option.flatMap(
      Option.map(decodeStreamName(value), ({ trigger }) => trigger.on),
      (stream) =>
        Option.isSome(streams.get(stream))
          ? Option.none()
          : Option.some(unknownStreamError(file, streams, stream)),
    ),
  unloadedStream: (file, value, declared) =>
    Option.flatMap(
      Option.map(decodeStreamName(value), ({ trigger }) => trigger.on),
      (stream) => {
        const plugin = pluginOfStream(stream) ?? stream;
        const named = declared.has(plugin) || plugins.bundled.some((bundled) => bundled === plugin);
        return !named ||
          Option.isSome(streams.get(stream)) ||
          plugins.loaded.some((name) => name === plugin) ||
          // The server's own streams belong to no plugin.
          streams.streams.some(({ name }) => pluginOfStream(name) === plugin)
          ? Option.none()
          : Option.some(unknownStreamError(file, streams, stream));
      },
    ),
  renderPrompt: Effect.fn("ConfigParser.renderPrompt")(
    (loop: LoopFile, context: Schema.JsonObject) => render(engine, streams, loop, context),
  ),
});
