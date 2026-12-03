import { assert, it } from "@effect/vitest";
import { LoopCiPolicy, LoopLabels } from "@usine/config/loop";
import { GitHubLabelName } from "@usine/core/label";
import { AttemptTask } from "@usine/core/attempt";
import { CiPolicy } from "@usine/core/ci";
import { LoopLabelChange, LoopName, type OutcomeLabels } from "@usine/core/loop";
import { Option, Schema } from "effect";
import {
  labelInstructions,
  recordedPrompt,
  withGeneratedInstructions,
} from "../src/trigger-submission.ts";

const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 1800 });
const ci = Option.some(LoopCiPolicy.make(policy));
const prompt = "Fix the failing checks.";
const noOutcome: OutcomeLabels = [];
const withCiInstructions = (text: string, settings: typeof ci) =>
  withGeneratedInstructions(text, {
    ci: settings,
    labels: Option.none(),
    outcomeLabels: noOutcome,
  });

it("removes the recorded CI handoff instructions, whatever their wording", () => {
  const earlier = Schema.NonEmptyString.make("\n\nAn earlier wording of the CI handoff.");
  const recorded = {
    task: AttemptTask.make(`${prompt}${earlier}`),
    ciInstructions: Option.some(earlier),
    ciPolicy: Option.some(policy),
    outcomeLabels: noOutcome,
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
      outcomeLabels: noOutcome,
    }),
    { prompt, removed: "current-wording", removedLabelInstructions: false },
  );
  assert.deepStrictEqual(
    recordedPrompt({
      task: AttemptTask.make(prompt),
      ciInstructions: Option.none(),
      ciPolicy: Option.some(policy),
      outcomeLabels: noOutcome,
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
      outcomeLabels: noOutcome,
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
      outcomeLabels: noOutcome,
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
  const outcomeLabels = [GitHubLabelName.make("review-passed")];
  const generated = withGeneratedInstructions(prompt, { ci, labels, outcomeLabels });
  assert(Option.isSome(generated.ciInstructions));
  assert.strictEqual(
    generated.task,
    `${prompt}${labelInstructions(outcomeLabels)}${generated.ciInstructions.value}`,
  );
  assert.include(generated.task, "Do not add or remove labels, except to add one of the outcome");
  assert.deepStrictEqual(
    recordedPrompt({
      task: generated.task,
      ciInstructions: generated.ciInstructions,
      ciPolicy: Option.some(policy),
      outcomeLabels,
    }),
    { prompt, removed: "recorded", removedLabelInstructions: true },
  );

  const withoutCi = withGeneratedInstructions(prompt, {
    ci: Option.none(),
    labels,
    outcomeLabels: noOutcome,
  });
  assert.strictEqual(withoutCi.task, `${prompt}${labelInstructions(noOutcome)}`);
  assert.isTrue(withoutCi.task.endsWith("Do not add or remove labels."));
  assert.deepStrictEqual(
    recordedPrompt({
      task: withoutCi.task,
      ciInstructions: Option.none(),
      ciPolicy: Option.none(),
      outcomeLabels: noOutcome,
    }),
    { prompt, removed: "none", removedLabelInstructions: true },
  );
  assert.strictEqual(withCiInstructions(prompt, Option.none()).task, prompt);
});
