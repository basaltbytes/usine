import { expect, it } from "@effect/vitest";
import { Effect, type Schema } from "effect";
import {
  type ConfigurationEntityKind,
  ConfigurationEntityId,
  ConfigurationEntityKey,
} from "../src/configuration/model.ts";
import {
  formatConfigurationForm,
  parseConfigurationForm,
  validateConfigurationForm,
} from "../src/configuration/forms.ts";

const entityKey = (kind: ConfigurationEntityKind, identifier: string) =>
  ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(identifier) });

/** Returns `value` with `key` set to `next`, or removed when `next` is undefined. */
const withKey = (
  value: Schema.JsonObject,
  key: string,
  next: Schema.Json | undefined,
): Schema.JsonObject => {
  const { [key]: _previous, ...rest } = value;
  return next === undefined ? rest : { ...rest, [key]: next };
};

const ciPolicy = "ci: { fix_loop: widgets/fix, timeout_seconds: 3600 }\n";

it.effect("keeps plugin settings and checks secret mappings when switching from YAML", () =>
  Effect.gen(function* () {
    const key = entityKey("plugin", "tracker");
    const entry = {
      package: "usine-plugin-tracker",
      poll_interval: 60,
      webhooks: { enabled: true },
      secrets: { token: "TRACKER_TOKEN" },
    };
    const yaml = formatConfigurationForm(key, entry);
    const parsed = yield* parseConfigurationForm(key, yaml);
    expect(parsed).toEqual(entry);
    const error = yield* parseConfigurationForm(
      key,
      yaml.replace("TRACKER_TOKEN", "bad name"),
    ).pipe(Effect.flip);
    expect(error.details).toContainEqual(expect.objectContaining({ path: ["secrets", "token"] }));
  }),
);

it.effect.each([
  { priority: "10", ci: "" },
  { priority: "-1", ci: ciPolicy },
  { priority: "'item.tick.cron == \"0 9 * * *\" ? -1 : 0'", ci: ciPolicy },
])("keeps priority $priority and CI policy '$ci' through text → value → text", ({ priority, ci }) =>
  Effect.gen(function* () {
    const key = entityKey("loop", "daily-check");
    const text =
      '---\ntrigger: { on: schedule, cron: "0 9 * * *", tz: Europe/Paris, if: "item.tick.cron != unknown" }\nagent: developer\nrepository: { expression: "repo.name" }\nselector: { repos: [acme/project], tags: [app] }\napproval: required\nstep: inspect\nmax_cycles: 7\npermissions: read\npriority: 10\n---\n# Inspect\nReview {{ repo.name }} at {{ item.tick.scheduledAt }}.\n';
    const value = yield* parseConfigurationForm(
      key,
      text.replace("priority: 10", `${ci}priority: ${priority}`),
    );
    const formatted = formatConfigurationForm(key, value);
    expect(formatted).toContain("max_cycles: 7");
    expect(formatted).toContain("priority:");
    expect(formatted).toContain("expression: repo.name");
    expect(formatted).not.toContain("outcomes");
    const reread1 = yield* parseConfigurationForm(key, formatted);
    expect(reread1).toEqual(value);
  }),
);

it.effect("keeps a project's repository order and lanes through value → text → value", () =>
  Effect.gen(function* () {
    const key = entityKey("project", "product");
    const value = yield* parseConfigurationForm(
      key,
      "id: product\nname: Product\nrepositories: [acme/api, acme/web]\nlanes: [{ name: Ready, sources: [{ label: ready }] }]\n",
    );
    const reread2 = yield* parseConfigurationForm(key, formatConfigurationForm(key, value));
    expect(reread2).toEqual(value);
  }),
);

it.each([
  { outcomeLabels: [], written: undefined },
  { outcomeLabels: ["review"], written: "outcome_labels:\n  - review" },
])(
  "writes the stored outcome labels $outcomeLabels of an earlier version as $written",
  ({ outcomeLabels, written }) => {
    const formatted = formatConfigurationForm(entityKey("loop", "implement"), {
      name: "implement",
      trigger: { on: "issue", if: "true" },
      agent: "developer",
      outcomeLabels,
      body: "Implement the issue.",
    });
    expect(formatted).not.toContain("outcomeLabels");
    if (written === undefined) expect(formatted).not.toContain("outcome_labels");
    else expect(formatted).toContain(written);
  },
);

it.effect("keeps a pull request loop's named outcomes when another field changes", () =>
  Effect.gen(function* () {
    const key = entityKey("loop", "review-pr");
    const value = yield* parseConfigurationForm(
      key,
      "---\ntrigger: { on: pr, if: 'true' }\nagent: reviewer\nlabels:\n  outcomes:\n    passed: { when: No blocking finding., add: [ready-to-merge] }\n    findings: { when: A blocking finding., add: [agent-review-findings] }\n---\nReview the pull request.\n",
    );
    const edited = withKey(value, "maxCycles", 5);
    const formatted = formatConfigurationForm(key, edited);
    expect(formatted).toContain("outcomes:");
    expect(formatted).toContain("findings:");
    const reread3 = yield* parseConfigurationForm(key, formatted);
    expect(reread3).toEqual(edited);
  }),
);

it.effect("keeps an issue loop's declared label changes when another field changes", () =>
  Effect.gen(function* () {
    const key = entityKey("loop", "implement");
    const value = yield* parseConfigurationForm(
      key,
      "---\ntrigger: { on: issue, if: 'true' }\nagent: developer\nlabels:\n  on_start: { remove: [ready-for-agent], add: [agent-in-progress] }\n  on_question: { add: [ready-for-agent] }\n---\nImplement the issue.\n",
    );
    const edited = withKey(value, "maxCycles", 5);
    const formatted = formatConfigurationForm(key, edited);
    expect(formatted).toContain("on_start:");
    expect(formatted).toContain("on_question:");
    expect(formatted).not.toContain("onStart");
    const reread4 = yield* parseConfigurationForm(key, formatted);
    expect(reread4).toEqual(edited);
  }),
);

it.effect(
  "a pull-request loop keeps labels.on_green.pull_request through value → text → value",
  () =>
    Effect.gen(function* () {
      const key = entityKey("loop", "implement");
      const value = yield* parseConfigurationForm(
        key,
        "---\ntrigger: { on: issue, if: 'true' }\nagent: developer\nci: { fix_loop: widgets/fix, timeout_seconds: 3600 }\nlabels:\n  on_green:\n    remove: [agent-in-progress]\n    pull_request: { add: [ready-for-review] }\n---\nImplement the issue.\n",
      );
      const edited = withKey(value, "maxCycles", 5);
      const formatted = formatConfigurationForm(key, edited);
      expect(formatted).toContain("on_green:");
      expect(formatted).toContain("pull_request:");
      expect(formatted).not.toContain("onGreen");
      expect(formatted).not.toContain("pullRequest");
      const reread5 = yield* parseConfigurationForm(key, formatted);
      expect(reread5).toEqual(edited);
    }),
);

it.effect("keeps an agent's decision brain through value → text → value", () =>
  Effect.gen(function* () {
    const key = entityKey("agent", "developer");
    const value = yield* parseConfigurationForm(
      key,
      "---\nharness: codex\nmodel: gpt-5.6-sol\noptions: { effort: high }\ndecision:\n  model: gpt-5.6-terra\n  options: { effort: low }\n---\nImplement the issue.\n",
    );
    const reread6 = yield* parseConfigurationForm(key, formatConfigurationForm(key, value));
    expect(reread6).toEqual(value);
    expect(formatConfigurationForm(key, withKey(value, "decision", undefined))).not.toContain(
      "decision:",
    );
  }),
);

it.effect("writes a pull request loop's check run and drops a cleared one", () =>
  Effect.gen(function* () {
    const key = entityKey("loop", "walkthrough");
    const value = yield* parseConfigurationForm(
      key,
      "---\ntrigger: { on: pr, if: 'true' }\nagent: developer\npermissions: read\ncheck: usine/walkthrough\n---\nWrite the walkthrough.\n",
    );
    const formatted = formatConfigurationForm(key, value);
    expect(formatted).toContain("check: usine/walkthrough");
    const reread7 = yield* parseConfigurationForm(key, formatted);
    expect(reread7).toEqual(value);
    expect(formatConfigurationForm(key, withKey(value, "check", { _tag: "None" }))).not.toContain(
      "check:",
    );
  }),
);

it.effect("a value with a wrongly typed field still formats", () =>
  Effect.gen(function* () {
    const key = entityKey("worker", "local");
    const value = { name: "local", kind: "local", max_concurrent_attempts: "two" };
    const problem = yield* validateConfigurationForm(key, value).pipe(Effect.flip);
    expect(problem.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ["max_concurrent_attempts"] })]),
    );
    expect(formatConfigurationForm(key, value)).toBe(
      "name: local\nkind: local\nmax_concurrent_attempts: two\n",
    );

    const loop = entityKey("loop", "implement");
    const invalidLoop = {
      name: "implement",
      trigger: { on: "issue", if: "true" },
      agent: 7,
      maxCycles: "many",
      body: "Implement the issue.",
    };
    yield* validateConfigurationForm(loop, invalidLoop).pipe(Effect.flip);
    const formatted = formatConfigurationForm(loop, invalidLoop);
    expect(formatted).toContain("agent: 7");
    expect(formatted).toContain("max_cycles: many");
    expect(formatted).toContain("Implement the issue.");
  }),
);

it.effect("keeps the tool budget and restrictions when a loop switches editors", () =>
  Effect.gen(function* () {
    const key = entityKey("loop", "triage");
    const value = yield* parseConfigurationForm(
      key,
      `---
trigger: { on: issue, if: "true" }
agent: developer
tools: [test.read, { use: test.act, with: { projects: [api] } }]
tool_budget: 7
---
Triage.
`,
    );
    const formatted = formatConfigurationForm(key, value);
    expect(formatted).toContain("tool_budget: 7");
    const reread = yield* parseConfigurationForm(key, formatted);
    expect(reread).toEqual(value);
  }),
);
