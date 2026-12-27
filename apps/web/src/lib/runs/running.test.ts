import { assert, describe, it } from "vitest";
import { runningGroups } from "~/lib/runs/running";
import { runningFixture } from "~/lib/runs/running-fixture";

const { overview, needs, desk } = runningFixture();

/** Returns each row as its number, its text on the right, and what its card says of the work. */
const shown = (groups: ReturnType<typeof runningGroups>) =>
  groups.map(({ project, rows }) => [
    project?.name ?? null,
    rows.map(({ item, loop, word, step, reason }) => [
      item?.number ?? loop,
      word,
      step === null ? reason : `${step.verb} ${step.subject}`,
    ]),
  ]);

describe("runningGroups", () => {
  // Catches a run that is listed twice, a review under its pull request, and a wrong reason.
  it("lists what waits for the operator, then the attempts, by project", () => {
    assert.deepStrictEqual(shown(runningGroups(overview, needs, desk.running)), [
      [
        "basaltbytes/usine",
        [
          [2017, "Approval", "ready-for-agent added by usine-supervisor"],
          [2005, "Failed", "Out of memory"],
          [1998, "Budget used", "10 of 10 runs"],
          [1987, "Question", "Hide the lanes, or show them empty?"],
          [2016, "Running", "Reading apps/rune/src/state/run/actions.rs"],
          [2041, "Running", "Running cargo test -p usine-rune updates"],
          ["nightly-audit", "Running", null],
        ],
      ],
      [
        "basaltbytes/website",
        [
          [87, "Failed", "Agent failure"],
          // It runs too, and has one row.
          [90, "Waiting", "The session has answered. command: axe --all"],
        ],
      ],
    ]);
  });

  it("puts the work of an unlisted project first, without a project", () => {
    const [usine] = overview.projects;
    assert.isDefined(usine);
    const groups = runningGroups({ ...overview, projects: [usine] }, needs, desk.running);
    assert.deepStrictEqual(
      groups.map(({ project, rows }) => [project?.name ?? null, rows.length]),
      [
        [null, 2],
        ["basaltbytes/usine", 7],
      ],
    );
  });
});
