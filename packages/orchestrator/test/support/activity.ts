import { type ActivityDraft, ActivityLog } from "@usine/engine/activity";
import { Effect, Layer } from "effect";

/** Keeps the entries that the operator adds in `drafts`, in order, and reads an empty log. */
export const memoryActivityLog = (drafts: Array<ActivityDraft> = []) =>
  Layer.succeed(ActivityLog)({
    append: (draft) => Effect.sync(() => void drafts.push(draft)),
    page: () => Effect.succeed({ entries: [], more: false }),
    sweep: Effect.succeed(0),
  });
