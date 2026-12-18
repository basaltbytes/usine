import { WorkerNotice } from "@usine/core/attempt/channel";
import { PoolRateLimitsUpdated } from "@usine/core/agent/session";

export const workerNotices: ReadonlySet<string> = new Set(
  WorkerNotice.members.map((notice) => notice.fields._tag.schema.literal),
);

export const poolRateLimitsTag = PoolRateLimitsUpdated.fields._tag.schema.literal;

export const backgroundEvents: ReadonlySet<string> = new Set([
  "AnswerWaiting",
  "AnswerWaitEnded",
  "SessionStarted",
  "SessionFinished",
  "SessionIdle",
  "BackgroundWorkUpdated",
]);
