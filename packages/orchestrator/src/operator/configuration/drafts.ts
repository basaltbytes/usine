import {
  ConfigurationDraftView,
  type ConfigurationDraft,
} from "@usine/api/configuration";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/config/configuration";
import type { ConfigFileError } from "@usine/config/file";
import {
  checkConfigurationDraft,
  ConfigurationFormKind,
  formatConfigurationForm,
  parseConfigurationDraft,
} from "@usine/config/folder-codec";
import { writeYaml } from "@usine/config/yaml/writer";
import { Effect, Schema } from "effect";

const hasForm = Schema.is(ConfigurationFormKind);

const problemsOf = (error: ConfigFileError) =>
  error.details ?? [{ path: [], message: error.message }];

/**
 * Reads `draft`, a draft of the entity `key` as text or as form JSON, and returns it in both forms
 * with the problems that its schema finds, before CEL and reference checks. A value that its
 * schema refuses still gets its text, so that a half-edited form can switch to text.
 */
export const configurationDraft = Effect.fn("ConfigurationEditor.draftView")(function* (
  key: ConfigurationEntityKey,
  draft: ConfigurationDraft,
) {
  const form = hasForm(key.kind);
  if (draft.text !== undefined) {
    const parsed = yield* Effect.result(parseConfigurationDraft(key, draft.text));
    const problems = parsed._tag === "Success" ? [] : problemsOf(parsed.failure);
    yield* Effect.logDebug("Read a configuration draft's text", {
      entity: key.key,
      problems: problems.length,
    });
    return ConfigurationDraftView.make({
      key,
      value: parsed._tag === "Success" && form ? parsed.success : null,
      text: draft.text,
      problems,
    });
  }
  const checked = yield* Effect.result(checkConfigurationDraft(key, draft.value));
  const problems = checked._tag === "Success" ? [] : problemsOf(checked.failure);
  yield* Effect.logDebug("Read a configuration draft's value", {
    entity: key.key,
    problems: problems.length,
  });
  return ConfigurationDraftView.make({
    key,
    value: form ? draft.value : null,
    text: formatConfigurationForm(key, draft.value),
    problems,
  });
});

/**
 * Returns the text that a new entity of `kind` named `identifier` starts from. A loop runs
 * `agent`, and an agent starts on Codex.
 */
export const entityTemplate = (
  kind: ConfigurationEntityKind,
  identifier: string,
  agent: string,
): string => {
  switch (kind) {
    case "binding":
      return writeYaml({ name: identifier, role: "viewer" });
    case "agent":
      return `---\n${writeYaml({ harness: "codex", model: "gpt-6-astra", effort: "medium" })}---\n\nComplete one repository task at a time. Follow the repository instructions, run the required checks, and record any blocker on the issue or pull request.\n`;
    case "loop":
      return `---\n${writeYaml({
        trigger: {
          on: "issue",
          if: 'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready-for-agent")',
        },
        agent,
      })}---\n\nComplete issue #{{ item.number }}: {{ item.title }}.\n`;
    case "worker":
      return writeYaml({ name: identifier, kind: "local", max_concurrent_attempts: 1 });
    case "project":
      return writeYaml({ id: identifier, name: identifier, repositories: [], lanes: [] });
    case "repository":
      return writeYaml({ name: identifier });
    case "label":
      return writeYaml({ name: identifier.slice(identifier.indexOf("/") + 1), color: "808080" });
    case "settings":
      return writeYaml({ settings: { poll_interval: 60 } });
  }
};
