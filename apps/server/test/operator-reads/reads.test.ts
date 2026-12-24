// @module-tag timing
import { it, layer } from "@effect/vitest";
import { checkOverview, operatorReads } from "./fixture.ts";
import {
  checkBoardTools,
  checkCardTools,
  checkInstanceTools,
  checkReadTools,
  checkRunTools,
  checkTaskTools,
} from "./tools.ts";

const size = { initialItems: 301, openRuns: 1, history: true };

layer(operatorReads(size), { excludeTestServices: true })((it) => {
  it.effect("keeps 300 done tasks and 837 runs below 1 MB", () => checkOverview(size));

  it.effect(
    "reads the lanes and their card counts through the operator tools in results that fit one tool result",
    checkBoardTools,
  );

  // The two halves together read every card.
  it.effect.each([
    { from: 0, to: 150 },
    { from: 150, to: size.initialItems },
  ])(
    "reads each lane's cards $from to $to through the operator tools in results that fit one tool result",
    checkCardTools,
  );

  it.effect(
    "reads every run and item text of a busy task through the operator tools in results that fit one tool result",
    checkTaskTools,
  );

  it.effect(
    "reads a running run's brief, transcript, and texts through the operator tools in results that fit one tool result",
    checkRunTools,
  );

  it.effect(
    "reads the configuration, a large pull request, and the instance's lists through the operator tools in results that fit one tool result",
    checkInstanceTools,
  );
});

it.effect("calls every read tool, or says why not", () => checkReadTools);
