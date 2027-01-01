import { retiredEffort } from "../brain-form.ts";
import { RoleBinding } from "@usine/core/access";
import { DeclaredLabel } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import { Project } from "../project/project.ts";
import { Effect, Option, Record, Schema } from "effect";
import { ManagedRepoFromYaml, SupervisorRule, UsineConfig, WorkerFromYaml } from "../factory.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import { AUTHORED_LOOP_KEYS, parseAgentFile, parseLoopDraft } from "../parser.ts";
import { PluginEntryFromYaml } from "../plugin/plugin.ts";
import { parseYamlDocument } from "../yaml/document.ts";
import { writeYaml } from "../yaml/writer.ts";
import type { ConfigurationEntityKey } from "./model.ts";
import { AgentJson, LoopJson } from "./entities.ts";

const {
  bindings: _bindings,
  rules: _rules,
  workers: _workers,
  repos: _repos,
  projects: _projects,
  ...settings
} = UsineConfig.fields;
const SettingsEntity = Schema.Struct(settings);
// A project's labels are `label` entities, so the `project` entity has none.
const { labels: _projectLabels, ...projectFields } = Project.fields;
const projectKeys = { releaseBranches: "release_branches" } as const;
const ProjectEntity = Schema.Struct(projectFields).pipe(Schema.encodeKeys(projectKeys));
const ProjectDraft = Schema.Struct({
  ...projectFields,
  repositories: Schema.Array(RepositoryName),
}).pipe(Schema.encodeKeys(projectKeys));
const formSchemas = {
  binding: RoleBinding,
  rule: SupervisorRule,
  project: ProjectEntity,
  agent: AgentJson,
  loop: LoopJson,
  plugin: PluginEntryFromYaml,
  worker: WorkerFromYaml,
  repository: ManagedRepoFromYaml,
  settings: SettingsEntity,
};
/** The entity kinds supported by configuration forms; labels use the text editor. */
export const ConfigurationFormKind = Schema.Literals(Record.keys(formSchemas));
const isFormKind = Schema.is(ConfigurationFormKind);

/**
 * Checks `value` against the entity schema selected by `key` and returns the original JSON object.
 * Unsupported kinds, unknown fields, or schema failures return `ConfigFileError`; CEL and
 * reference checks happen separately.
 */
export const validateConfigurationForm = (
  key: ConfigurationEntityKey,
  value: Schema.JsonObject,
) => {
  if (!isFormKind(key.kind))
    return Effect.fail(
      ConfigFileError.make({
        file: InstancePath.make(key.key),
        stage: "schema",
        expression: Option.none(),
        message: "Use the text editor for this configuration entity.",
      }),
    );
  const retired = retiredEffort(InstancePath.make(key.key), key.kind, value);
  if (Option.isSome(retired)) return Effect.fail(retired.value);
  const schema = formSchemas[key.kind];
  return Schema.decodeEffect(schema)(value, {
    onExcessProperty: "error",
    errors: "all",
  }).pipe(
    Effect.as(value),
    Effect.mapError((error) => ConfigFileError.fromSchema(InstancePath.make(key.key), error)),
  );
};

/**
 * Parses export-format `text` for `key` into form JSON. Allows empty project membership in drafts
 * and omits repository lanes; loop expressions remain unchecked. Invalid syntax or schema fields
 * fail with `ConfigFileError`.
 */
export const parseConfigurationForm = (key: ConfigurationEntityKey, text: string) => {
  const file = InstancePath.make(key.key);
  if (key.kind === "loop")
    return parseLoopDraft(InstancePath.make(`loops/${key.identifier}.md`), text).pipe(
      Effect.flatMap(Schema.encodeEffect(LoopJson)),
      Effect.flatMap((value) => Schema.decodeUnknownEffect(Schema.JsonObject)(value)),
      Effect.catchTag("SchemaError", (error) =>
        Effect.fail(ConfigFileError.fromSchema(file, error)),
      ),
    );
  if (key.kind === "agent")
    return parseAgentFile(InstancePath.make(`agents/${key.identifier}.md`), text).pipe(
      Effect.flatMap(Schema.encodeEffect(AgentJson)),
      Effect.flatMap((value) => Schema.decodeUnknownEffect(Schema.JsonObject)(value)),
      Effect.catchTag("SchemaError", (error) =>
        Effect.fail(ConfigFileError.fromSchema(file, error)),
      ),
    );
  return parseYamlDocument(file, text).pipe(
    Effect.flatMap((document) => Schema.decodeUnknownEffect(Schema.JsonObject)(document.toJS())),
    Effect.catchTag("SchemaError", (error) => Effect.fail(ConfigFileError.fromSchema(file, error))),
    Effect.flatMap((value) => {
      if (key.kind === "project")
        return Schema.decodeUnknownEffect(ProjectDraft)(value, {
          onExcessProperty: "error",
          errors: "all",
        }).pipe(
          Effect.as(value),
          Effect.mapError((error) => ConfigFileError.fromSchema(file, error)),
        );
      if (key.kind === "repository") {
        const { lanes: _lanes, ...repository } = value;
        return validateConfigurationForm(key, repository);
      }
      return validateConfigurationForm(key, value);
    }),
  );
};

/**
 * Checks a draft `value` of the entity `key` against its form schema, or, for a label, which has
 * no form, against the schema of a declared label. Fails with `ConfigFileError`, whose `details`
 * give each problem's field path; CEL and reference checks happen separately.
 */
export const checkConfigurationDraft = (key: ConfigurationEntityKey, value: Schema.JsonObject) =>
  key.kind === "label"
    ? Schema.decodeUnknownEffect(DeclaredLabel)(value, {
        onExcessProperty: "error",
        errors: "all",
      }).pipe(
        Effect.as(value),
        Effect.mapError((error) => ConfigFileError.fromSchema(InstancePath.make(key.key), error)),
      )
    : validateConfigurationForm(key, value);

/**
 * Parses draft `text` of the entity `key` like `parseConfigurationForm`, and a label's YAML
 * against the schema of a declared label.
 */
export const parseConfigurationDraft = (key: ConfigurationEntityKey, text: string) => {
  if (key.kind !== "label") return parseConfigurationForm(key, text);
  const file = InstancePath.make(key.key);
  return parseYamlDocument(file, text).pipe(
    Effect.flatMap((document) => Schema.decodeUnknownEffect(Schema.JsonObject)(document.toJS())),
    Effect.catchTag("SchemaError", (error) => Effect.fail(ConfigFileError.fromSchema(file, error))),
    Effect.flatMap((value) => checkConfigurationDraft(key, value)),
  );
};

const objectValue = (value: Schema.Json | undefined): Schema.JsonObject =>
  Schema.is(Schema.JsonObject)(value) ? value : {};
const stringValue = (value: Schema.Json | undefined): string =>
  Schema.is(Schema.String)(value) ? value : Schema.is(Schema.Finite)(value) ? String(value) : "";

/** Returns `value` with each key of `names` renamed to its file name. */
const renamed = (
  value: Schema.JsonObject,
  names: { readonly [key: string]: string },
): Schema.JsonObject =>
  Object.fromEntries(Object.entries(value).map(([key, field]) => [names[key] ?? key, field]));

/** Returns the form `labels` of a loop with snake_case keys, `on_green.pull_request` included. */
const labelsFile = (labels: Schema.JsonObject): Schema.JsonObject => {
  const encoded = renamed(labels, {
    onStart: "on_start",
    onQuestion: "on_question",
    onBlocked: "on_blocked",
    onGreen: "on_green",
  });
  return labels.onGreen === undefined
    ? encoded
    : {
        ...encoded,
        on_green: renamed(objectValue(labels.onGreen), { pullRequest: "pull_request" }),
      };
};

/** Writes a loop's form JSON as its file: the frontmatter in the file's keys, then the prompt. */
const loopFile = (value: Schema.JsonObject): string => {
  const {
    name: _name,
    body,
    maxCycles,
    outcomeLabels,
    selector,
    repository,
    priority,
    ci,
    check,
    labels,
    ...rest
  } = value;
  const selected = objectValue(selector);
  const work = objectValue(repository);
  const ranked = objectValue(priority);
  const configured = objectValue(ci);
  const named = objectValue(check);
  const declared = objectValue(labels);
  let frontmatter: Schema.JsonObject = renamed(
    { ...rest, maxCycles: maxCycles ?? 3 },
    AUTHORED_LOOP_KEYS,
  );
  // Earlier versions stored an empty list for every loop. Validation rejects a non-empty one.
  const unset =
    outcomeLabels === undefined || (Array.isArray(outcomeLabels) && outcomeLabels.length === 0);
  if (!unset) frontmatter = { ...frontmatter, outcome_labels: outcomeLabels };
  if (selected._tag === "Some")
    frontmatter = { ...frontmatter, selector: objectValue(selected.value) };
  if (work._tag === "Some") frontmatter = { ...frontmatter, repository: work.value ?? "" };
  if (ranked._tag === "Some") frontmatter = { ...frontmatter, priority: ranked.value ?? 1 };
  if (configured._tag === "Some")
    frontmatter = {
      ...frontmatter,
      ci: renamed(objectValue(configured.value), {
        fixLoop: "fix_loop",
        timeoutSeconds: "timeout_seconds",
      }),
    };
  if (named._tag === "Some") frontmatter = { ...frontmatter, check: named.value ?? "" };
  if (declared._tag === "Some")
    frontmatter = { ...frontmatter, labels: labelsFile(objectValue(declared.value)) };
  return `---\n${writeYaml(frontmatter)}---\n${stringValue(body)}`;
};

/**
 * Writes the form JSON `value` of the entity `key` as the text of its file: Markdown with YAML
 * frontmatter for an agent or a loop, and YAML for the other kinds. Unlike
 * `formatConfigurationEntity`, it accepts a value that the form schema refuses, such as a
 * half-edited form, and writes the fields that it has.
 */
export const formatConfigurationForm = (
  key: ConfigurationEntityKey,
  value: Schema.JsonObject,
): string => {
  if (key.kind === "loop") return loopFile(value);
  if (key.kind !== "agent") return writeYaml(value);
  const { name: _name, persona, ...frontmatter } = value;
  return `---\n${writeYaml(frontmatter)}---\n${stringValue(persona)}`;
};
