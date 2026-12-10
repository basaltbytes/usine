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

/** A repository whose poll failed, or a loop's item that the poll couldn't fetch. */
export const pollFailed = failure(
  "github.poll_failed",
  Schema.Struct({
    repository: Schema.String,
    errorTag: Schema.String,
    message: Schema.String,
    status: Schema.NullOr(Schema.Int),
  }),
  "Polling {repository} failed",
  "{message}",
);

/** A label that the instance declares and that the poll couldn't create in a repository. */
export const labelNotCreated = failure(
  "github.label_not_created",
  Schema.Struct({
    repository: Schema.String,
    label: Schema.String,
    errorTag: Schema.String,
    message: Schema.String,
    status: Schema.NullOr(Schema.Int),
  }),
  "Label {label} not created in {repository}",
  "usine couldn't create the label {label} in {repository}: {message}",
);

/** The catalog of the `github` plugin. */
export const gitHubMessages: ReadonlyArray<MessageDeclaration> = [pollFailed, labelNotCreated];
