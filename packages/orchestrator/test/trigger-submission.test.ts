import { ToolName } from "@usine/core/tool";
import { assert, it } from "@effect/vitest";
import { DeclaredEffect, EffectName, GITHUB_LABELS } from "@usine/core/effect";
import { LoopLabels } from "@usine/config/loop";
import { GitHubLabelName } from "@usine/core/label";
import { AttemptTask } from "@usine/core/attempt";
import { CiPolicy } from "@usine/core/ci";
import { LoopLabelChange, LoopName, LoopOutcome } from "@usine/core/loop";
import { Option, Schema } from "effect";
import {
  CI_INSTRUCTIONS,
  ISSUE_INSTRUCTIONS,
  LABEL_INSTRUCTIONS,
  recordedPrompt,
  withGeneratedInstructions,
} from "../src/trigger-submission.ts";

const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 1800 });
const ci = Option.some(policy);
const prompt = "Fix the failing checks.";
const noOutcome = Option.none<string>();
const withCiInstructions = (text: string, settings: typeof ci) =>
  withGeneratedInstructions(text, { ci: settings, labels: Option.none() });

it("removes the recorded CI handoff instructions, whatever their wording", () => {
  const earlier = Schema.NonEmptyString.make("\n\nAn earlier wording of the CI handoff.");
  const recorded = {
    task: AttemptTask.make(`${prompt}${earlier}`),
    ciInstructions: Option.some(earlier),
    ciPolicy: Option.some(policy),
    outcomeInstructions: noOutcome,
    effectInstructions: Option.none(),
  };
  assert.deepStrictEqual(recordedPrompt(recorded), {
    prompt,
    removed: "recorded",
    removedLabelInstructions: false,
  });
  const replaced = withCiInstructions(recordedPrompt(recorded).prompt, ci);
  assert.notInclude(replaced.task, earlier);
  assert.strictEqual(replaced.task.split(CI_INSTRUCTIONS).length, 2);
});

it("removes the current CI handoff instructions from an Event recorded without them", () => {
  const { task } = withCiInstructions(prompt, ci);
  assert.deepStrictEqual(
    recordedPrompt({
      task,
      ciInstructions: Option.none(),
      ciPolicy: Option.some(policy),
      outcomeInstructions: noOutcome,
      effectInstructions: Option.none(),
    }),
    { prompt, removed: "current-wording", removedLabelInstructions: false },
  );
  assert.deepStrictEqual(
    recordedPrompt({
      task: AttemptTask.make(prompt),
      ciInstructions: Option.none(),
      ciPolicy: Option.some(policy),
      outcomeInstructions: noOutcome,
      effectInstructions: Option.none(),
    }),
    { prompt, removed: "none", removedLabelInstructions: false },
  );
});

it("leaves the task unchanged when the CI handoff instructions aren't its end", () => {
  const current = withCiInstructions("", ci).ciInstructions;
  assert(Option.isSome(current));
  const earlier = "\n\nAn earlier wording of the CI handoff.";
  // A legacy Event that quotes today's wording earlier, as a CI log excerpt can, and ends with
  // an older wording.
  const quoting = AttemptTask.make(`${prompt}${current.value}\n\nLog excerpt.${earlier}`);
  assert.deepStrictEqual(
    recordedPrompt({
      task: quoting,
      ciInstructions: Option.none(),
      ciPolicy: Option.some(policy),
      outcomeInstructions: noOutcome,
      effectInstructions: Option.none(),
    }),
    { prompt: quoting, removed: "none", removedLabelInstructions: false },
  );
  // Recorded instructions that more text follows.
  const amended = AttemptTask.make(`${prompt}${current.value}\n\nAn amendment.`);
  assert.deepStrictEqual(
    recordedPrompt({
      task: amended,
      ciInstructions: current,
      ciPolicy: Option.some(policy),
      outcomeInstructions: noOutcome,
      effectInstructions: Option.none(),
    }),
    { prompt: amended, removed: "none", removedLabelInstructions: false },
  );
});

it("appends the label sentence before the CI handoff, and the recorded prompt excludes both", () => {
  const labels = Option.some(
    LoopLabels.make({
      onStart: Option.some(
        LoopLabelChange.make({ remove: [GitHubLabelName.make("ready-for-agent")] }),
      ),
    }),
  );
  const generated = withGeneratedInstructions(prompt, { ci, labels });
  assert(Option.isSome(generated.ciInstructions));
  assert.strictEqual(
    generated.task,
    `${prompt}${LABEL_INSTRUCTIONS}${generated.ciInstructions.value}${ISSUE_INSTRUCTIONS}`,
  );
  assert.include(generated.task, "Do not add or remove labels.");
  assert.deepStrictEqual(
    recordedPrompt({
      task: generated.task,
      ciInstructions: generated.ciInstructions,
      ciPolicy: Option.some(policy),
      outcomeInstructions: generated.outcomeInstructions,
      effectInstructions: generated.effectInstructions,
    }),
    { prompt, removed: "recorded", removedLabelInstructions: true },
  );

  const withoutCi = withGeneratedInstructions(prompt, { ci: Option.none(), labels });
  assert.strictEqual(withoutCi.task, `${prompt}${LABEL_INSTRUCTIONS}${ISSUE_INSTRUCTIONS}`);
  assert.isTrue(withoutCi.task.endsWith(ISSUE_INSTRUCTIONS));
  assert.deepStrictEqual(
    recordedPrompt({
      task: withoutCi.task,
      ciInstructions: Option.none(),
      ciPolicy: Option.none(),
      outcomeInstructions: noOutcome,
      effectInstructions: Option.none(),
    }),
    { prompt, removed: "none", removedLabelInstructions: true },
  );
  assert.strictEqual(withCiInstructions(prompt, Option.none()).task, prompt + ISSUE_INSTRUCTIONS);
});

it("ends the task with the generated outcome list, and the recorded prompt excludes it", () => {
  const labels = Option.some(
    LoopLabels.make({
      outcomes: Option.some({
        passed: LoopOutcome.make({
          when: "You posted the review and it has no blocking finding.",
          add: [GitHubLabelName.make("ready-to-merge")],
        }),
        findings: LoopOutcome.make({
          when: "You posted a review with\n  at least one blocking finding.",
        }),
      }),
    }),
  );
  const generated = withGeneratedInstructions(prompt, { ci: Option.none(), labels });
  assert(Option.isSome(generated.outcomeInstructions));
  assert.strictEqual(
    generated.task,
    `${prompt}${LABEL_INSTRUCTIONS}${generated.outcomeInstructions.value}${ISSUE_INSTRUCTIONS}`,
  );
  assert.isTrue(
    generated.task
      .slice(0, -ISSUE_INSTRUCTIONS.length)
      .endsWith(
        [
          "- [usine:outcome passed]: You posted the review and it has no blocking finding.",
          "- [usine:outcome findings]: You posted a review with at least one blocking finding.",
        ].join("\n"),
      ),
  );
  assert.deepStrictEqual(
    recordedPrompt({
      task: generated.task,
      ciInstructions: Option.none(),
      ciPolicy: Option.none(),
      outcomeInstructions: generated.outcomeInstructions,
      effectInstructions: generated.effectInstructions,
    }),
    { prompt, removed: "none", removedLabelInstructions: true },
  );

  // A loop with one outcome needs no marker, so the task has no outcome list.
  const single = withGeneratedInstructions(prompt, {
    ci: Option.none(),
    labels: Option.some(
      LoopLabels.make({ outcomes: Option.some({ done: LoopOutcome.make({ when: "Done." }) }) }),
    ),
  });
  assert(Option.isNone(single.outcomeInstructions));
  assert.strictEqual(single.task, `${prompt}${LABEL_INSTRUCTIONS}${ISSUE_INSTRUCTIONS}`);
});

it("tells the agent of a loop with a CI policy to push and not to wait, without a handoff", () => {
  const { task, ciInstructions } = withCiInstructions(prompt, ci);
  assert.deepStrictEqual(ciInstructions, Option.some(CI_INSTRUCTIONS));
  assert.strictEqual(task, `${prompt}${CI_INSTRUCTIONS}${ISSUE_INSTRUCTIONS}`);
  assert.include(CI_INSTRUCTIONS, "Push your commits to the pull request's branch before you end");
  assert.include(CI_INSTRUCTIONS, "don't wait for CI");
  assert.include(task, "[usine:issue <number>]");
  assert.notInclude(task, "on_green");
});

it("lists even one outcome of a loop with a CI policy, for an attempt that pushes no commit", () => {
  const generated = withGeneratedInstructions(prompt, {
    ci,
    labels: Option.some(
      LoopLabels.make({
        outcomes: Option.some({
          "nothing-to-fix": LoopOutcome.make({ when: "CI has nothing to fix." }),
        }),
      }),
    ),
  });
  assert(Option.isSome(generated.outcomeInstructions));
  assert.include(generated.outcomeInstructions.value, "If you push no commit to the pull request");
  assert.include(generated.outcomeInstructions.value, "usine ignores the marker");
  assert.strictEqual(
    generated.task,
    `${prompt}${LABEL_INSTRUCTIONS}${generated.outcomeInstructions.value}${CI_INSTRUCTIONS}${ISSUE_INSTRUCTIONS}`,
  );
  assert.isTrue(
    generated.outcomeInstructions.value.endsWith(
      "- [usine:outcome nothing-to-fix]: CI has nothing to fix.",
    ),
  );
});

it("replaces a plugin's recorded instructions once when a queued CI fix is rechecked", () => {
  const name = EffectName.make("fixture.post");
  const post = DeclaredEffect.make({ use: name, on: ["failed"], with: {} });
  const labels = DeclaredEffect.make({
    use: GITHUB_LABELS,
    on: ["start"],
    with: { add: ["active"] },
  });
  const loop = { ci, labels: Option.none(), effects: [labels, post, post] };
  const registry = {
    specs: [
      {
        name,
        args: Schema.Json,
        moments: ["failed"],
        streams: "any",
        templated: false,
        revertible: false,
        idempotent: false,
        instructions: Option.some("\n\nReport failures."),
      },
    ] as const,
  };
  const first = withGeneratedInstructions(prompt, loop, registry);
  const recorded = recordedPrompt({ ...first, ciPolicy: ci });
  assert.strictEqual(recorded.prompt, prompt);
  assert.isTrue(recorded.removedLabelInstructions);
  assert.strictEqual(
    first.task,
    `${prompt}${LABEL_INSTRUCTIONS}\n\nReport failures.${CI_INSTRUCTIONS}${ISSUE_INSTRUCTIONS}`,
  );
  assert.strictEqual(withGeneratedInstructions(recorded.prompt, loop, registry).task, first.task);
  assert.strictEqual(
    withCiInstructions(recorded.prompt, ci).task,
    withCiInstructions(prompt, ci).task,
  );
});

it("adds the tool naming instruction only for loops with tools and strips it on CI recheck", () => {
  const loop = { ci, labels: Option.none() };
  const without = withGeneratedInstructions(prompt, { ...loop, tools: [] });
  assert.equal(without.task, `${prompt}${CI_INSTRUCTIONS}${ISSUE_INSTRUCTIONS}`);
  const listed = withGeneratedInstructions(prompt, {
    ...loop,
    tools: [ToolName.make("test.read")],
  });
  assert.include(listed.task, "Tools written as <plugin>.<tool>");
  assert.equal(recordedPrompt({ ...listed, ciPolicy: ci }).prompt, prompt);
});

it("keeps the item's label sentence beside the opened-issue one, and strips both from a recorded prompt", () => {
  const generated = withGeneratedInstructions(prompt, {
    ci: Option.none(),
    labels: Option.none(),
    effects: [
      DeclaredEffect.make({
        use: GITHUB_LABELS,
        on: ["outcome.real"],
        with: { target: "opened_issue", add: ["ready-for-agent"] },
      }),
    ],
  });
  assert.include(generated.task, LABEL_INSTRUCTIONS);
  assert.include(generated.task, "Don't add a label to an issue that you open: usine adds them.");
  assert.strictEqual(recordedPrompt({ ...generated, ciPolicy: Option.none() }).prompt, prompt);
});
