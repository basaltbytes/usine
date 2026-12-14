import { Canceled, Failed, Succeeded, type TurnState } from "@usine/core/conversation";
import { expect, it } from "vitest";
import {
  ada,
  answered,
  canceledBy,
  conversationOf,
  interrupted,
  queued,
  reportedUsage,
  running,
} from "./fixture";
import { conversationUsage } from "./usage";

const usageOf = (...states: ReadonlyArray<TurnState>) => {
  const { turns } = conversationOf(
    states.map((state, minute) => ({
      turn: `t-${minute}`,
      member: ada,
      text: "Why?",
      minute,
      state,
    })),
  );
  // Moving the first report to the end puts the latest of three reports in the middle.
  return conversationUsage([...turns.slice(1), ...turns.slice(0, 1)]);
};

it("keeps the latest reported totals through unmetered and pending turns in message order", () => {
  const usage = usageOf(
    Succeeded.make({ ...answered(1), usage: reportedUsage(50, 0.25) }),
    Failed.make({ ...interrupted(2), usage: reportedUsage(200, 1) }),
    interrupted(3),
    Canceled.make({ ...canceledBy(4, ada), usage: reportedUsage(250, 1.25) }),
    running(5),
    queued,
  );
  expect(usage?.total).toEqual({ tokens: 250, costUsd: 1.25 });
  expect(usage?.lastTurn).toEqual({ tokens: 50, costUsd: 0.25 });
});

it("distinguishes a first report of zero from a conversation without reports", () => {
  expect(usageOf(answered(1), running(2))).toBeUndefined();
  const usage = usageOf(Succeeded.make({ ...answered(1), usage: reportedUsage(0, 0) }));
  expect(usage?.lastTurn).toEqual({ tokens: 0, costUsd: 0 });
});

it("does not attribute the full price to a turn after an unpriced report", () => {
  const usage = usageOf(
    Succeeded.make({ ...answered(1), usage: reportedUsage(80) }),
    Succeeded.make({ ...answered(2), usage: reportedUsage(120, 0.1) }),
  );
  expect(usage?.total.costUsd).toBe(0.1);
  expect(usage?.lastTurn).toEqual({ tokens: 40, costUsd: undefined });
});

it("keeps the new totals but omits negative turn deltas when usage resets", () => {
  const usage = usageOf(
    Succeeded.make({ ...answered(1), usage: reportedUsage(120000, 2) }),
    Succeeded.make({ ...answered(2), usage: reportedUsage(5000, 0.1) }),
  );
  expect(usage?.total).toEqual({ tokens: 5000, costUsd: 0.1 });
  expect(usage?.lastTurn).toEqual({ tokens: undefined, costUsd: undefined });
});
