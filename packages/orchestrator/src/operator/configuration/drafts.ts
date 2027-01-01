import { ConfigurationDraftView, type ConfigurationDraft } from "@usine/api/configuration";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/config/configuration";
import {
  brainForm,
  brainFormPath,
  keepStoredOptions,
  markRemovedOptions,
  storedBrains,
  supervisorOptionsProblem,
} from "@usine/config/brain-form";
import type { ConfigFileError } from "@usine/config/file";
import {
  checkConfigurationDraft,
  ConfigurationFormKind,
  formatConfigurationForm,
  parseConfigurationDraft,
} from "@usine/config/folder-codec";
import { writeYaml } from "@usine/config/yaml/writer";
import { defaultEffort, modelCatalog } from "@usine/core/agent/model-catalog";
import { Effect, Option, Schema } from "effect";

const hasForm = Schema.is(ConfigurationFormKind);

const problemsOf = (error: ConfigFileError) =>
  error.details ?? [{ path: [], message: error.message }];

/**
 * Reads `draft`, a draft of the entity `key` as text or as form JSON, and returns it in both forms
 * with the problems that its schema finds, before CEL and reference checks. A value that its
 * schema refuses still gets its text, so that a half-edited form can switch to text. Form JSON and
 * the problems of a draft sent as form JSON have the `effort` of a brain where the forms show it.
 * `stored` is the value that the draft replaces, whose options the text of a form keeps, or `None`
 * for a new entity. A text that changes the options of the supervisor has a problem and no form
 * JSON, because the settings form would undo the change.
 */
export const configurationDraft = Effect.fn("ConfigurationEditor.draftView")(function* (
  key: ConfigurationEntityKey,
  draft: ConfigurationDraft,
  stored: Option.Option<Schema.Json>,
) {
  const form = hasForm(key.kind);
  if (draft.text !== undefined) {
    const parsed = yield* Effect.result(parseConfigurationDraft(key, draft.text));
    const unshown =
      parsed._tag === "Success"
        ? supervisorOptionsProblem(key.kind, parsed.success, stored)
        : Option.none();
    if (Option.isSome(unshown))
      yield* Effect.logInfo("Kept a draft as text, because its form would undo changed options", {
        entity: key.key,
      });
    const problems =
      parsed._tag === "Success" ? Option.toArray(unshown) : problemsOf(parsed.failure);
    yield* Effect.logDebug("Read a configuration draft's text", {
      entity: key.key,
      problems: problems.length,
    });
    const shown = (value: Schema.JsonObject) =>
      Option.match(stored, {
        onNone: () => brainForm(key.kind, value),
        onSome: (before) => markRemovedOptions(key.kind, brainForm(key.kind, value), before),
      });
    return ConfigurationDraftView.make({
      key,
      value:
        parsed._tag === "Success" && form && Option.isNone(unshown) ? shown(parsed.success) : null,
      text: draft.text,
      problems,
    });
  }
  const kept = Option.flatMap(stored, (before) => keepStoredOptions(key.kind, draft.value, before));
  const value = storedBrains(
    key.kind,
    Option.getOrElse(kept, () => draft.value),
  );
  const checked = yield* Effect.result(checkConfigurationDraft(key, value));
  const problems =
    checked._tag === "Success"
      ? []
      : problemsOf(checked.failure).map((problem) => ({
          ...problem,
          path: brainFormPath(key.kind, draft.value, problem.path),
        }));
  yield* Effect.logDebug("Read a configuration draft's value", {
    entity: key.key,
    keptOptions: Option.isSome(kept),
    problems: problems.length,
  });
  return ConfigurationDraftView.make({
    key,
    value: form ? draft.value : null,
    text: formatConfigurationForm(key, value),
    problems,
  });
});

/**
 * Returns the draft that a new entity of `kind` named `identifier` starts from: the text of an
 * agent's or a loop's file, and the value of every other kind, which opens in the form even when
 * it needs fields that the person fills in, such as a role binding's member. A loop runs `agent`,
 * an agent starts on Codex, and a plugin's entry starts empty, with the plugin's defaults.
 */
export const entityTemplate = (
  kind: ConfigurationEntityKind,
  identifier: string,
  agent: string,
): ConfigurationDraft => {
  switch (kind) {
    case "rule":
      return {
        text: writeYaml({
          name: identifier,
          scope: { _tag: "Instance" },
          paused: true,
          trigger: { on: "usine.need", if: 'kind == "RunFailureNeed"' },
          instruction: "Explain why the run failed and suggest a next step.",
        }),
      };
    case "binding":
      return { value: { name: identifier, role: "viewer" } };
    case "agent": {
      const brain = { harness: "codex", model: "gpt-6-astra" };
      return {
        text: `---\n${writeYaml({ ...brain, options: { effort: defaultEffort(modelCatalog, brain) } })}---\n\nComplete one repository task at a time. Follow the repository instructions, run the required checks, and record any blocker on the issue or pull request.\n`,
      };
    }
    case "loop":
      return {
        text: `---\n${writeYaml({
          trigger: {
            on: "github.issue",
            if: 'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready-for-agent")',
          },
          agent,
        })}---\n\nComplete issue #{{ item.number }}: {{ item.title }}.\n`,
      };
    case "worker":
      return { value: { name: identifier, kind: "local", max_concurrent_attempts: 1 } };
    case "project":
      return { value: { id: identifier, name: identifier, repositories: [], lanes: [] } };
    case "repository":
      return { value: { name: identifier } };
    case "label":
      return { value: { name: identifier.slice(identifier.indexOf("/") + 1), color: "808080" } };
    case "settings":
      return { value: { settings: { ci_poll_interval: 60 } } };
    case "plugin":
      return { value: {} };
  }
};
