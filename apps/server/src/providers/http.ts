import type { ProviderCredentialError } from "@usine/gateway/credentials";
import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { ProviderRequestFailed, ProviderUnavailable } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { AccountApi } from "@usine/api";
import { ProviderLogins } from "./control.ts";

/**
 * Runs `use` with the provider logins, or fails with `provider.unavailable` while the server has
 * none. A failure of `use` is `provider.request_failed`, which quotes it.
 */
const withLogins = <A>(
  use: (logins: ProviderLogins["Service"]) => Effect.Effect<A, ProviderCredentialError>,
) =>
  Effect.gen(function* () {
    const logins = yield* Effect.serviceOption(ProviderLogins);
    if (Option.isNone(logins)) {
      yield* Effect.logWarning("Provider request refused: the server has no provider logins");
      return yield* apiError(ProviderUnavailable, {});
    }
    return yield* use(logins.value).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Provider request failed", { message: error.message }),
      ),
      Effect.mapError((error) => apiError(ProviderRequestFailed, { detail: error.message })),
    );
  });

const acknowledged = { ok: true };

/** The handlers of the provider connection group. */
export const providerHandlers = HttpApiBuilder.group(AccountApi, "providers", (routes) =>
  routes
    .handle("status", () => withLogins((logins) => logins.status))
    .handle("begin", ({ payload }) =>
      withLogins((logins) => logins.begin(payload.target, payload.provider)),
    )
    .handle("code", ({ payload }) =>
      withLogins((logins) => logins.submit(payload.id, payload.code)).pipe(Effect.as(acknowledged)),
    )
    .handle("key", ({ payload }) =>
      withLogins((logins) => logins.apiKey(payload.target, payload.provider, payload.key)).pipe(
        Effect.as(acknowledged),
      ),
    )
    .handle("disconnect", ({ payload }) =>
      withLogins((logins) => logins.disconnect(payload.target, payload.provider)).pipe(
        Effect.as(acknowledged),
      ),
    )
    .handle("cancel", ({ params }) =>
      withLogins((logins) => logins.cancel(params.id)).pipe(Effect.as(acknowledged)),
    ),
);
