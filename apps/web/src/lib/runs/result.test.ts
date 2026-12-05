import { describe, expect, it } from "vitest";
import { resultParts, runVerdict } from "~/lib/runs/result";

describe("resultParts", () => {
  it("takes the outcome marker off the message and splits at the first paragraph", () => {
    expect(resultParts("[usine:outcome findings]\nTwo findings.\n\n- one\n- two")).toEqual({
      outcome: "findings",
      text: "Two findings.\n\n- one\n- two",
      headline: "Two findings.",
      rest: "- one\n- two",
    });
  });

  it("leaves out the CI wait marker and its JSON line", () => {
    expect(
      resultParts('Pushed the fix.\n\n[usine:awaiting-ci]\n{"pull_request":7,"head":"abc"}').text,
    ).toBe("Pushed the fix.");
    expect(resultParts('[usine:awaiting-ci]\n{"pull_request":7}').text).toBe("");
  });

  it("keeps a message without a marker or a second paragraph whole", () => {
    expect(resultParts("Rebased onto main.")).toEqual({
      outcome: null,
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
      state,
      attempts: [{ outcome: state === "Succeeded" ? { _tag: "Succeeded", outcome } : null }],
    }) as never;

  it("names the outcome of a run that succeeded with one", () => {
    expect(runVerdict(run("Succeeded", "ready-to-merge"))).toEqual({
      text: "Ready to merge",
      state: "outcome",
    });
    expect(runVerdict(run("Succeeded"), "passed").text).toBe("Passed");
  });

  it("falls back to the state", () => {
    expect(runVerdict(run("Succeeded"))).toEqual({ text: "Done", state: "Succeeded" });
    expect(runVerdict(run("Failed"))).toEqual({ text: "Failed", state: "Failed" });
    expect(runVerdict(run("Waiting")).text).toBe("Waiting for approval");
  });
});
