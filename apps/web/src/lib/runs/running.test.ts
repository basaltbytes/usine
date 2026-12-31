import { RunningAttemptView } from "@usine/api/desk";
import { BackgroundWaitNeed } from "@usine/api/needs";
import { RunSummaryView } from "@usine/api/run";
import { RunId } from "@usine/core/run";
import { assert, describe, it } from "vitest";
import { sentryItem } from "~/lib/needs-you/approval";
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

  // Catches a run on a plugin's item that has only its loop, and one that loses the item's name
  // while it waits for background work, because that entry doesn't have the name.
  it("names a run on a plugin's item by the item, also while an entry replaces its row", () => {
    const [review, , audit] = desk.running;
    const wait = needs.find((need) => need._tag === "BackgroundWaitNeed");
    assert(review !== undefined && audit !== undefined && wait !== undefined);
    const on = (label: string, id: string) =>
      RunningAttemptView.make({
        ...audit,
        run: RunSummaryView.make({ ...audit.run, id: RunId.make(id) }),
        source: sentryItem(79, label),
      });
    const waiting = BackgroundWaitNeed.make({
      ...wait,
      runId: RunId.make("waits"),
      itemKey: audit.run.itemKey,
    });
    const names = runningGroups(
      overview,
      [waiting],
      [
        on("CORE-M Error: write conflict", "runs"),
        on("CORE-N Error: request timed out", "waits"),
        // The issue of a task comes before the name that its stream gives it.
        RunningAttemptView.make({ ...review, source: sentryItem(80, "acme/api#2035") }),
        audit,
      ],
    ).flatMap(({ rows }) =>
      rows.map(({ item, source, loop }) => item?.number ?? source?.label ?? loop),
    );
    assert.sameMembers(names, [
      "CORE-N Error: request timed out",
      "CORE-M Error: write conflict",
      2016,
      "nightly-audit",
    ]);
  });
});
