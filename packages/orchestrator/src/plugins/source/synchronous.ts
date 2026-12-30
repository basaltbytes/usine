import type { PluginName } from "@usine/core/plugin";
import { Cause, Queue, Result } from "effect";
import { reasonOf } from "../bound.ts";

type Handler = "approval" | "describe" | "pullRequest";

export type HandlerOutcome =
  | {
      readonly _tag: "Failed";
      readonly plugin: PluginName;
      readonly handler: Handler;
      readonly reason: string;
    }
  | { readonly _tag: "Recovered"; readonly plugin: PluginName; readonly handler: Handler };

export const trackHandler = (outcomes: Queue.Enqueue<HandlerOutcome>, handler: Handler) => {
  const failed = new Set<PluginName>();
  return <A>(plugin: PluginName, answer: Result.Result<A, unknown>) => {
    if (Result.isSuccess(answer)) {
      if (failed.delete(plugin))
        Queue.offerUnsafe(outcomes, { _tag: "Recovered", plugin, handler });
      return Result.succeed(answer.success);
    }
    const reason = reasonOf(Cause.die(answer.failure));
    failed.add(plugin);
    Queue.offerUnsafe(outcomes, { _tag: "Failed", plugin, handler, reason });
    return Result.fail(reason);
  };
};
