import { StaleOn, staleOn } from "./changes.ts";
import { ProviderConnection, SubscriptionLogin } from "@usine/core/agent/provider";
import { Schema, Struct } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { AuthenticationHttpPolicy } from "./auth.ts";
import { providerErrors } from "./errors/errors.ts";

/** A provider whose status could not be read on its destination, such as a missing harness. */
const ProviderUnavailable = Schema.Struct({
  ...Struct.pick(ProviderConnection.fields, ["provider", "id", "label", "accepts", "mark"]),
  error: Schema.String,
});

/** The progress of a subscription login that usine signs in on a destination. */
export const ProviderLoginState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("starting") }),
  Schema.Struct({
    status: Schema.Literal("authorizing"),
    url: Schema.String,
    code: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("connected") }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String }),
  Schema.Struct({ status: Schema.Literal("cancelled") }),
]);
export type ProviderLoginState = typeof ProviderLoginState.Type;

/** A subscription login on a destination, and its progress. */
export const ProviderLoginView = Schema.Struct({
  id: Schema.String,
  target: Schema.String,
  provider: SubscriptionLogin,
  state: ProviderLoginState,
});
export type ProviderLoginView = typeof ProviderLoginView.Type;

/** A destination of provider credentials, such as a gateway, and the providers that it lists. */
export const ProviderTarget = Schema.Struct({
  target: Schema.String,
  label: Schema.String,
  providers: Schema.Array(Schema.Union([ProviderConnection, ProviderUnavailable])),
});
export type ProviderTarget = typeof ProviderTarget.Type;

/** Every destination, with its providers or the error that hid them, and the pending logins. */
export const ProviderStatus = Schema.Struct({
  targets: Schema.Array(
    Schema.Union([
      ProviderTarget,
      Schema.Struct({ target: Schema.String, label: Schema.String, error: Schema.String }),
    ]),
  ),
  logins: Schema.Array(ProviderLoginView),
});
export type ProviderStatus = typeof ProviderStatus.Type;

const ok = Schema.Struct({ ok: Schema.Boolean });
const secret = Schema.Redacted(
  Schema.NonEmptyString.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\r\n]+$/u)),
);
/** A provider of the destination, named by its slot or ID, or by the subscription login it accepts. */
const named = { target: Schema.NonEmptyString, provider: Schema.NonEmptyString };
/** The body of `begin`: the destination, and the subscription login to sign in there. */
export const BeginRequest = Schema.Struct({
  target: Schema.NonEmptyString,
  provider: SubscriptionLogin,
});
/** The body of `code`: the ID of the pending login, and the authorization code. */
export const CodeRequest = Schema.Struct({ id: Schema.String, code: secret });
/** The body of `key`: the destination, the provider, and its API key. */
export const KeyRequest = Schema.Struct({ ...named, key: secret });
/** The body of `disconnect`: the destination and the provider. */
export const DisconnectRequest = Schema.Struct(named);

/** The model providers of the instance's destinations, and their sign-ins and API keys. */
export const ProviderApi = HttpApiGroup.make("providers")
  .add(
    HttpApiEndpoint.get("status", "/api/providers", {
      success: ProviderStatus,
      error: providerErrors,
    })
      .annotate(StaleOn, staleOn({ kind: "configuration" }, { kind: "worker" }))
      .annotate(OpenApi.Summary, "Read provider connections")
      .annotate(
        OpenApi.Description,
        "Returns the providers of configured gateways or local harnesses, each with its ID, display name, the credentials it accepts, and credential metadata, and pending authorization prompts. Requires instance admin or setup access.",
      ),
    HttpApiEndpoint.post("begin", "/api/providers/login", {
      payload: BeginRequest,
      success: ProviderLoginView,
      error: providerErrors,
    })
      .annotate(OpenApi.Summary, "Start provider sign-in")
      .annotate(
        OpenApi.Description,
        "Starts an isolated native provider login. Poll connection status for its authorization page and device code.",
      ),
    HttpApiEndpoint.post("code", "/api/providers/code", {
      payload: CodeRequest,
      success: ok,
      error: providerErrors,
    })
      .annotate(OpenApi.Summary, "Submit a Claude authorization code")
      .annotate(
        OpenApi.Description,
        "Passes the code to the pending Claude login. Completed credentials transfer to the configured destination.",
      ),
    HttpApiEndpoint.delete("cancel", "/api/providers/login/:id", {
      params: { id: Schema.String },
      success: ok,
      error: providerErrors,
    })
      .annotate(OpenApi.Summary, "Cancel provider sign-in")
      .annotate(
        OpenApi.Description,
        "Stops an unfinished login and preserves the previously saved credential.",
      ),
    HttpApiEndpoint.put("key", "/api/providers/key", {
      payload: KeyRequest,
      success: ok,
      error: providerErrors,
    })
      .annotate(OpenApi.Summary, "Connect a provider API key")
      .annotate(
        OpenApi.Description,
        "Saves an API key on the selected destination and updates gateway worker routing. `provider` names a provider that the destination lists, by its slot or ID, or by the subscription login it accepts.",
      ),
    HttpApiEndpoint.post("disconnect", "/api/providers/disconnect", {
      payload: DisconnectRequest,
      success: ok,
      error: providerErrors,
    })
      .annotate(OpenApi.Summary, "Disconnect a provider")
      .annotate(
        OpenApi.Description,
        "Removes the saved credential and gateway worker routing, cancelling any unfinished login for this destination and provider.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(AuthenticationHttpPolicy);
