import { CommitSha } from "@usine/core/repository";
import { describe, expect, it } from "vitest";
import { headDistance, walkthroughPayload, withPullRequestState } from "./outputs";

const pin = CommitSha.make("a".repeat(40));
const head = CommitSha.make("b".repeat(40));
const compiled = (commit: string, compiledHead: string, distance: number) => ({
  commit,
  headDistance: distance,
  pr: { head: compiledHead },
});

describe("headDistance", () => {
  it("is 0 when the walkthrough's pin is the pull request head", () => {
    expect(headDistance(pin, compiled(pin, head, 3))).toBe(0);
  });

  it("is the compiled distance when the payload was compiled against the current head", () => {
    expect(headDistance(head, compiled(pin, head, 2))).toBe(2);
  });

  it("is unknown when the head moved after the compile, or the payload doesn't say", () => {
    expect(headDistance(head, compiled(pin, "c".repeat(40), 2))).toBeUndefined();
    expect(headDistance(head, { format: 2 })).toBeUndefined();
    expect(headDistance(undefined, compiled(pin, head, 2))).toBeUndefined();
  });
});

describe("walkthroughPayload", () => {
  it("returns the compiled payload of a walkthrough output's content", () => {
    const payload = compiled(pin, head, 0);
    expect(walkthroughPayload({ payload, source: "# Title" })).toStrictEqual(payload);
  });

  it("returns content of another shape as it is", () => {
    expect(walkthroughPayload({ lines: 0.9 })).toStrictEqual({ lines: 0.9 });
    expect(walkthroughPayload("text")).toBe("text");
  });
});

describe("withPullRequestState", () => {
  it("replaces the state that the payload was built with", () => {
    const payload = { title: "T", pr: { number: 42, state: "open" } };
    expect(withPullRequestState(payload, "merged")).toStrictEqual({
      title: "T",
      pr: { number: 42, state: "merged" },
    });
  });

  it("returns the payload as it is without a state or a pull request", () => {
    const payload = { title: "T", pr: { number: 42, state: "open" } };
    expect(withPullRequestState(payload, undefined)).toBe(payload);
    expect(withPullRequestState({ title: "T" }, "merged")).toStrictEqual({ title: "T" });
    expect(withPullRequestState("text", "merged")).toBe("text");
  });
});
