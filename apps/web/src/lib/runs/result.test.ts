import { describe, expect, it } from "vitest";
import { resultParts, runVerdict } from "~/lib/runs/result";

describe("resultParts", () => {
  it("takes the outcome marker off the message and splits at the first paragraph", () => {
    expect(resultParts("[usine:outcome findings]\nTwo findings.\n\n- one\n- two")).toEqual({
      outcome: "findings",
      ciWait: null,
      text: "Two findings.\n\n- one\n- two",
      headline: "Two findings.",
      rest: "- one\n- two",
    });
  });

  it("leaves out the CI wait marker and its JSON line", () => {
    expect(
      resultParts('Pushed the fix.\n\n[usine:awaiting-ci]\n{"pull_request":7,"head":"abc"}').text,
    ).toBe("Pushed the fix.");
    expect(resultParts("[usine:awaiting-ci]").text).toBe("");
  });

  it("reads what the run pushed and the label changes it asked for once CI passed", () => {
    expect(
      resultParts(
        '[usine:awaiting-ci]\n{"pull_request":7,"head":"abcdef0123","fix_loop":"fix","on_green":[{"item":7,"add":["ready-for-review"],"remove":[]},{"item":6,"remove":["in-progress"]}]}',
      ).ciWait,
    ).toEqual({
      pullRequest: 7,
      head: "abcdef0123",
      onGreen: [
        { item: 7, add: ["ready-for-review"], remove: [] },
        { item: 6, add: [], remove: ["in-progress"] },
      ],
    });
  });

  it("keeps a message without a marker or a second paragraph whole", () => {
    expect(resultParts("Rebased onto main.")).toEqual({
      outcome: null,
      ciWait: null,
      text: "Rebased onto main.",
      headline: "Rebased onto main.",
      rest: "",
    });
  });
});

describe("runVerdict", () => {
  // SAFETY: `runVerdict` reads only the Run's state and its last Attempt's outcome tag and name.
  const run = (state: "Succeeded" | "Failed" | "Waiting", outcome: string | null = null) =>
    ({
      state: { _tag: state },
      attempts: [{ outcome: state === "Succeeded" ? { _tag: "Succeeded", outcome } : null }],
    }) as never;

  it("names the outcome of a run that succeeded with one", () => {
    expect(runVerdict(run("Succeeded", "ready-to-merge"))).toEqual({
      text: "Ready to merge",
      state: "outcome",
      quiet: false,
    });
    expect(runVerdict(run("Succeeded"), "passed").text).toBe("Passed");
  });

  it("falls back to the state", () => {
    expect(runVerdict(run("Succeeded"))).toEqual({ text: "Done", state: "Succeeded", quiet: true });
    expect(runVerdict(run("Failed"))).toEqual({ text: "Failed", state: "Failed", quiet: true });
    expect(runVerdict(run("Waiting")).text).toBe("Waiting for approval");
  });
});
