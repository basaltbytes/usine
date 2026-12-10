import { type Brand, Schema } from "effect";

/**
 * The code of a message, such as `code_host.token_expired`: dot-separated lowercase segments,
 * whose first segment is a plugin's name or a core namespace.
 */
export const MessageCode = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_]*)+$/u, {
    message: "Expected a message code of dot-separated lowercase segments, such as run.failed",
  }),
).pipe(Schema.brand("MessageCode"));

export type MessageCode = typeof MessageCode.Type;

/**
 * A text that usine writes for a person. `message` is the default English sentence, as Markdown;
 * a client shows it as it is, or uses `code` and `data` to translate or rephrase.
 */
export class Message extends Schema.Class<Message, Brand.Brand<"@usine/core/message/Message">>(
  "@usine/core/Message",
)({
  code: MessageCode,
  /** The values that the sentence is built from. */
  data: Schema.JsonObject,
  message: Schema.String,
}) {}
