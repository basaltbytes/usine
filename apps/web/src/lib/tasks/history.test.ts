import { RunId } from "@usine/core/run";
import { describe, expect, it } from "vitest";
import { historyStages } from "~/lib/tasks/history";

// SAFETY: `historyStages` reads only the `id` and `loop` of a Run.
const run = (id: string, loop = "usine/develop") => ({ id, loop }) as never;
const lanes = (entries: Record<string, string | null>) =>
  new Map(Object.entries(entries).map(([id, lane]) => [RunId.make(id), lane]));
const listed = (stages: ReturnType<typeof historyStages>) =>
  stages.map(({ name, pass, runs }) => [name, pass, runs.map(({ id }) => id)]);

describe("historyStages", () => {
  it("groups consecutive runs by the lane they were triggered from, newest first", () => {
    expect(
      listed(
        historyStages(
          ["review-2", "fix-b", "fix-a", "review-1", "develop", "triage"].map((id) => run(id)),
          lanes({
            triage: "Triage",
            develop: "In progress",
            "review-1": "Review",
            "fix-a": "In progress",
            "fix-b": "In progress",
            "review-2": "Review",
          }),
        ),
      ),
    ).toEqual([
      ["Review", 2, ["review-2"]],
      ["In progress", 2, ["fix-b", "fix-a"]],
      ["Review", 1, ["review-1"]],
      ["In progress", 1, ["develop"]],
      ["Triage", 1, ["triage"]],
    ]);
  });

  it("groups a run without a lane by its loop's short name", () => {
    expect(
      listed(
        historyStages(
          [run("b", "usine/nightly"), run("a", "usine/nightly"), run("x")],
          lanes({ x: "Ready", a: null }),
        ),
      ),
    ).toEqual([
      ["nightly", 1, ["b", "a"]],
      ["Ready", 1, ["x"]],
    ]);
  });
});
