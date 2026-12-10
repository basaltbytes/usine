import type { ProviderCredentialError } from "@usine/gateway/credentials";
import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { authFailure } from "../auth/model.ts";
import { AccountApi } from "../openapi.ts";
import { ProviderLogins } from "./control.ts";

/** Runs `use` with the provider logins, or fails with HTTP 503 while the server has none. */
const withLogins = <A>(
  use: (logins: ProviderLogins["Service"]) => Effect.Effect<A, ProviderCredentialError>,
) =>
  Effect.gen(function* () {
    const logins = yield* Effect.serviceOption(ProviderLogins);
    if (Option.isNone(logins))
      return yield* authFailure("Provider connections are unavailable. Restart usine.", 503);
    return yield* use(logins.value).pipe(
      Effect.mapError((error) => authFailure(error.message, 503)),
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
