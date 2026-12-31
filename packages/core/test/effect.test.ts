import { assert, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  DeclaredEffect,
  EffectName,
  GITHUB_LABELS,
  LabelTarget,
  labelsOpenedIssue,
} from "../src/effect.ts";

const declared = (use: EffectName, target: string) =>
  DeclaredEffect.make({ use, on: ["outcome.real"], with: { target, add: ["ready-for-agent"] } });

it("recognizes only a github.labels entry that targets the opened issue, so no other loop tells the agent that usine labels its issues", () => {
  assert.isTrue(labelsOpenedIssue(declared(GITHUB_LABELS, "opened_issue")));
  assert.isFalse(labelsOpenedIssue(declared(GITHUB_LABELS, "item")));
  assert.isFalse(labelsOpenedIssue(declared(EffectName.make("acme.notify"), "opened_issue")));
});

it("accepts the target names that saved loops use, so no stored github.labels effect is refused or missing from Flow", () => {
  const accepts = Schema.is(LabelTarget);
  for (const target of ["item", "pull_request", "opened_issue"])
    assert.isTrue(accepts(target), target);
  assert.isFalse(accepts("issue"));
});
