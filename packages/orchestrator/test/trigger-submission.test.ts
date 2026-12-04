import { assert, it } from "@effect/vitest";
import { LoopCiPolicy, LoopLabels } from "@usine/config/loop";
import { GitHubLabelName } from "@usine/core/label";
import { AttemptTask } from "@usine/core/attempt";
import { CiPolicy } from "@usine/core/ci";
import { LoopLabelChange, LoopName, LoopOutcome } from "@usine/core/loop";
import { Option, Schema } from "effect";
import {
  LABEL_INSTRUCTIONS,
  recordedPrompt,
  withGeneratedInstructions,
} from "../src/trigger-submission.ts";

const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 1800 });
const ci = Option.some(LoopCiPolicy.make(policy));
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
  };
  assert.deepStrictEqual(recordedPrompt(recorded), {
    prompt,
    removed: "recorded",
    removedLabelInstructions: false,
  });
  const replaced = withCiInstructions(recordedPrompt(recorded).prompt, ci);
  assert.notInclude(replaced.task, earlier);
  assert.strictEqual(replaced.task.split("After pushing, end with").length, 2);
});

it("removes the current CI handoff instructions from an Event recorded without them", () => {
  const { task } = withCiInstructions(prompt, ci);
  assert.deepStrictEqual(
    recordedPrompt({
      task,
      ciInstructions: Option.none(),
      ciPolicy: Option.some(policy),
      outcomeInstructions: noOutcome,
    }),
    { prompt, removed: "current-wording", removedLabelInstructions: false },
  );
  assert.deepStrictEqual(
    recordedPrompt({
      task: AttemptTask.make(prompt),
      ciInstructions: Option.none(),
      ciPolicy: Option.some(policy),
      outcomeInstructions: noOutcome,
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
    `${prompt}${LABEL_INSTRUCTIONS}${generated.ciInstructions.value}`,
  );
  assert.include(generated.task, "Do not add or remove labels.");
  assert.deepStrictEqual(
    recordedPrompt({
      task: generated.task,
      ciInstructions: generated.ciInstructions,
      ciPolicy: Option.some(policy),
      outcomeInstructions: generated.outcomeInstructions,
    }),
    { prompt, removed: "recorded", removedLabelInstructions: true },
  );

  const withoutCi = withGeneratedInstructions(prompt, { ci: Option.none(), labels });
  assert.strictEqual(withoutCi.task, `${prompt}${LABEL_INSTRUCTIONS}`);
  assert.isTrue(withoutCi.task.endsWith("Do not add or remove labels."));
  assert.deepStrictEqual(
    recordedPrompt({
      task: withoutCi.task,
      ciInstructions: Option.none(),
      ciPolicy: Option.none(),
      outcomeInstructions: noOutcome,
    }),
    { prompt, removed: "none", removedLabelInstructions: true },
  );
  assert.strictEqual(withCiInstructions(prompt, Option.none()).task, prompt);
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
    `${prompt}${LABEL_INSTRUCTIONS}${generated.outcomeInstructions.value}`,
  );
  assert.isTrue(
    generated.task.endsWith(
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
  assert.strictEqual(single.task, `${prompt}${LABEL_INSTRUCTIONS}`);
});
