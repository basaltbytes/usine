import { MessageCode, MessageTemplate } from "@usine/core/message";
import type { MessageDeclaration } from "@usine/plugin/message";
import { Option, Schema } from "effect";

const failure = <Data>(
  code: string,
  data: Schema.Codec<Data, Schema.JsonObject>,
  title: string,
  template: string,
): MessageDeclaration<Data> => ({
  code: MessageCode.make(code),
  data,
  title: Option.some(MessageTemplate.make(title)),
  template: MessageTemplate.make(template),
});

/** A schedule loop whose agent isn't in the loaded roster. */
export const agentMissing = failure(
  "schedule.agent_missing",
  Schema.Struct({ loop: Schema.String, agent: Schema.String, message: Schema.String }),
  "{loop}: agent not loaded",
  "{message}",
);

/** A schedule whose cron times couldn't be computed now. */
export const cronFailed = failure(
  "schedule.cron_failed",
  Schema.Struct({
    loop: Schema.String,
    cron: Schema.String,
    tz: Schema.String,
    message: Schema.String,
  }),
  "{loop}: schedule not computed",
  "usine couldn't compute the times of {cron} in {tz}: {message}",
);

/** A repository whose tick couldn't be evaluated or submitted. */
export const tickFailed = failure(
  "schedule.tick_failed",
  Schema.Struct({
    loop: Schema.String,
    repository: Schema.String,
    scheduledAt: Schema.String,
    errorTag: Schema.String,
    message: Schema.String,
  }),
  "{loop}: tick failed in {repository}",
  "{message}",
);

/** The catalog of the `schedule` plugin. */
export const scheduleMessages: ReadonlyArray<MessageDeclaration> = [
  agentMissing,
  cronFailed,
  tickFailed,
];
