import { expect, it } from "vitest";
import { brainLine } from "~/lib/strings";
import { viewOfBrain } from "~/lib/testing/brain";

// Catches a line with the value of an effort in place of its label, and one with an empty part or a
// placeholder for an effort that isn't set.
it.each([
  { effort: "xhigh", line: "codex · gpt-6-astra · Extra high" },
  { effort: "experimental", line: "codex · gpt-6-astra · experimental" },
  { effort: undefined, line: "codex · gpt-6-astra" },
])("writes a brain with the effort $effort as '$line'", ({ effort, line }) => {
  const brain = viewOfBrain({
    harness: "codex",
    model: "gpt-6-astra",
    ...(effort !== undefined && { effort }),
  });
  expect(brainLine(brain, (id) => id)).toBe(line);
});
