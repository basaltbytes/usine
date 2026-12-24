import type { DeskView } from "@usine/api/desk";

/** The response body of `/api/views/desk` for a desk without Runs or Workers. */
export const emptyDeskJson = JSON.stringify({
  running: [],
  notMoving: [],
  lastOutcomes: [],
  workers: [],
  polls: [],
  usage: { measured: 0, tokens: 0, meanTokens: null, pools: [], cost: null },
} satisfies typeof DeskView.Encoded);
