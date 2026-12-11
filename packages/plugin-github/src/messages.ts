import { MessageCode, MessageTemplate } from "@usine/core/message";
import { LabelNotCreated, labelNotCreatedCode } from "@usine/github/items";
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
export const labelNotCreated: MessageDeclaration<LabelNotCreated> = {
  code: labelNotCreatedCode,
  data: LabelNotCreated,
  title: Option.some(MessageTemplate.make("Label {label} not created in {repository}")),
  template: MessageTemplate.make(
    "usine couldn't create the label {label} in {repository}: {message}",
  ),
};

/** Webhook hints set with a personal identity, which can't receive them; `mode` is the setting. */
export const webhooksNeedApp = failure(
  "github.webhooks_need_app",
  Schema.Struct({ mode: Schema.Literals(["deliveries", "endpoint"]) }),
  "Webhooks need a GitHub App",
  "github.identity: personal requires webhooks.mode: off, because webhook hints need a GitHub App.",
);

/**
 * The endpoint mode without a webhook secret, which it needs to verify each delivery; `mode` is
 * the setting.
 */
export const webhookSecretMissing = failure(
  "github.webhook_secret_missing",
  Schema.Struct({ mode: Schema.Literal("endpoint") }),
  "Webhook secret not set",
  "webhooks.mode: {mode} requires secrets.webhook_secret to name an environment variable that is set to the GitHub App's webhook secret. usine reads the variable when it starts: after you set it, restart the instance.",
);

/** An endpoint that has received no verified delivery for ten minutes since it started. */
export const webhookSilent = failure(
  "github.webhook_silent",
  Schema.Struct({ publicUrl: Schema.String }),
  "No webhook delivery received",
  "No verified delivery since the endpoint started or its settings last changed. Check {publicUrl}, the App's webhook active setting, and the variable that plugins.github.secrets.webhook_secret names. Polling continues.",
);

/** The catalog of the `github` plugin. */
export const gitHubMessages: ReadonlyArray<MessageDeclaration> = [
  pollFailed,
  labelNotCreated,
  webhooksNeedApp,
  webhookSecretMissing,
  webhookSilent,
];
