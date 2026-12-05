import { CommitSha } from "@usine/core/repository";
import { describe, expect, it } from "vitest";
import { headDistance } from "./outputs";

const pin = CommitSha.make("a".repeat(40));
const head = CommitSha.make("b".repeat(40));
const compiled = (compiledHead: string, distance: number) => ({
  headDistance: distance,
  pr: { head: compiledHead },
});

describe("headDistance", () => {
  it("is 0 when the walkthrough describes the pull request head", () => {
    expect(headDistance(pin, pin, compiled(head, 3))).toBe(0);
  });

  it("is the compiled distance when the payload was compiled against the current head", () => {
    expect(headDistance(pin, head, compiled(head, 2))).toBe(2);
  });

  it("is unknown when the head moved after the compile, or the payload doesn't say", () => {
    expect(headDistance(pin, head, compiled("c".repeat(40), 2))).toBeUndefined();
    expect(headDistance(pin, head, { format: 2 })).toBeUndefined();
    expect(headDistance(pin, undefined, compiled(head, 2))).toBeUndefined();
    expect(headDistance(null, head, compiled(head, 2))).toBeUndefined();
  });
});
