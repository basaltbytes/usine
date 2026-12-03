import { type Brand, DateTime, Effect, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChatGptTokens, idTokenAccount, jwtExpiry } from "./auth-file.ts";

/** The OAuth token endpoint that Codex refreshes ChatGPT logins at. */
export const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token";

/** Codex's public OAuth client ID; a login's refresh token works only with it. */
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

/** The token endpoint's error codes for a refresh token that can't be used again (Codex `classify_refresh_token_failure`). */
const REJECTED_CODES: ReadonlySet<string> = new Set([
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
]);

/** A string field that Codex reads as absent when it's null or empty. */
const OptionalText = Schema.String.pipe(Schema.NullOr, Schema.optionalKey);

const RefreshResponse = Schema.fromJsonString(
  Schema.Struct({
    access_token: OptionalText,
    refresh_token: OptionalText,
    id_token: OptionalText,
  }),
);
const decodeRefreshResponse = Schema.decodeUnknownOption(RefreshResponse);

const present = (value: string | null | undefined): Option.Option<string> =>
  Option.fromNullishOr(value).pipe(Option.filter((text) => text !== ""));

const decodeErrorText = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const decodeErrorObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })),
);
const decodeErrorCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);

/** An error code as OAuth servers send them; other text could echo a token, so it's dropped. */
const ERROR_CODE = /^[a-z0-9_.-]{1,64}$/u;

/**
 * Returns the error code in a token endpoint's error body, in lowercase: `error`, `error.code`,
 * or `code`, as Codex reads it. A value that doesn't look like a code is ignored.
 */
const tokenErrorCode = (body: string): Option.Option<string> =>
  decodeErrorText(body).pipe(
    Option.map(({ error }) => error),
    Option.orElse(() => Option.map(decodeErrorObject(body), ({ error }) => error.code)),
    Option.orElse(() => Option.map(decodeErrorCode(body), ({ code }) => code)),
    Option.map((code) => code.toLowerCase()),
    Option.filter((code) => ERROR_CODE.test(code)),
  );

/** The client error statuses that a later request can get past: a request timeout and a rate limit. */
const TRANSIENT_CLIENT_ERRORS: ReadonlySet<number> = new Set([408, 429]);

/**
 * Whether a refresh failure means the refresh token can't be used again: a client error other
 * than a timeout or rate limit, such as `invalid_grant`, or one of Codex's rejection codes.
 * Server errors and network errors are transient.
 */
const isRejection = (status: number, code: Option.Option<string>): boolean =>
  (status >= 400 && status < 500 && !TRANSIENT_CLIENT_ERRORS.has(status)) ||
  Option.exists(code, (value) => REJECTED_CODES.has(value));

/**
 * The error when the token endpoint didn't refresh a ChatGPT login. The message names no token
 * and no text from the token endpoint other than its error code.
 */
export class ChatGptRefreshFailed extends Schema.TaggedError<
  ChatGptRefreshFailed,
  Brand.Brand<"@usine/gateway/chatgpt/refresh/ChatGptRefreshFailed">
>()("ChatGptRefreshFailed", {
  /**
   * The token endpoint's status and error code when it rejected the refresh token, which only a
   * new login fixes; `None` for a failure that a later refresh can get past.
   */
  rejected: Schema.Option(
    Schema.Struct({ status: Schema.Int, code: Schema.Option(Schema.String) }),
  ),
  /** A diagnostic explanation that excludes token values. */
  message: Schema.String,
}) {}

/** A refreshed ChatGPT login, with the ID token that the token endpoint returned, if any. */
export interface RefreshedChatGptTokens {
  readonly tokens: ChatGptTokens;
  readonly idToken: Option.Option<string>;
  /** Whether the token endpoint rotated the refresh token. */
  readonly rotated: boolean;
}

/**
 * Exchanges the refresh token of `tokens` at `tokenUrl` with Codex's refresh request, and
 * returns the new tokens. The account and the refresh token stay as they were when the answer
 * has none. The client span is disabled, so no token is recorded in a trace.
 */
export const refreshChatGptTokens = Effect.fn("ChatGptTokens.refresh")(function* (
  tokenUrl: string,
  tokens: ChatGptTokens,
) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.post(tokenUrl).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bodyJsonUnsafe({
      client_id: CODEX_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: Redacted.value(tokens.refreshToken),
    }),
  );
  const answer = yield* client.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (body) => ({ status: response.status, body })),
    ),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.catchTag("HttpClientError", (error) =>
      ChatGptRefreshFailed.make({ rejected: Option.none(), message: error.reason._tag }),
    ),
  );
  if (answer.status < 200 || answer.status >= 300) {
    const code = tokenErrorCode(answer.body);
    return yield* ChatGptRefreshFailed.make({
      rejected: isRejection(answer.status, code)
        ? Option.some({ status: answer.status, code })
        : Option.none(),
      message: `the token endpoint answered ${String(answer.status)} (${Option.getOrElse(code, () => "no error code")})`,
    });
  }
  const body = decodeRefreshResponse(answer.body);
  const accessToken = Option.flatMap(body, ({ access_token }) => present(access_token));
  if (Option.isNone(body) || Option.isNone(accessToken))
    return yield* ChatGptRefreshFailed.make({
      rejected: Option.none(),
      message: "the token endpoint's answer has no access_token",
    });
  const refreshToken = present(body.value.refresh_token);
  const idToken = present(body.value.id_token);
  const now = yield* DateTime.now;
  const refreshed: RefreshedChatGptTokens = {
    tokens: ChatGptTokens.make({
      accessToken: Redacted.make(accessToken.value),
      refreshToken: Option.match(refreshToken, {
        onNone: () => tokens.refreshToken,
        onSome: Redacted.make,
      }),
      accountId: tokens.accountId.pipe(
        Option.orElse(() => Option.flatMap(idToken, idTokenAccount)),
      ),
      expiresAt: jwtExpiry(accessToken.value),
      lastRefresh: Option.some(now),
    }),
    idToken,
    rotated: Option.isSome(refreshToken),
  };
  return refreshed;
});
