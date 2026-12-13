import { type HttpClientError, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { DateTime, Effect, Option, Redacted, Schema } from "effect";

import {
  GitHubApiError,
  GitHubRateLimitError,
  InvalidGitHubResponseError,
  type GitHubOperation,
} from "./error.ts";

export const API_ROOT = "https://api.github.com";
const API_VERSION = "2026-03-10";

const GITHUB_HEADERS = {
  accept: "application/vnd.github+json",
  "user-agent": "usine",
  "x-github-api-version": API_VERSION,
};

/** Sets GitHub's media type, API version, and user agent, with no credential. */
export const anonymous = HttpClientRequest.setHeaders(GITHUB_HEADERS);

export const authorized = (credential: Redacted.Redacted<string>) =>
  HttpClientRequest.setHeaders({
    ...GITHUB_HEADERS,
    authorization: `Bearer ${Redacted.value(credential)}`,
  });

export const transportError = (
  operation: GitHubOperation,
  error: HttpClientError.HttpClientError,
) =>
  GitHubApiError.make({
    operation,
    status: error.response === undefined ? Option.none() : Option.some(error.response.status),
    message:
      error.response === undefined
        ? "Could not send the request to GitHub"
        : `GitHub returned HTTP status ${error.response.status}`,
  });

/** A refusal of a token that isn't authorized for an organization's SAML single sign-on. */
interface SsoRefusal {
  /** GitHub's link that authorizes the token for the organization, valid for one hour. */
  readonly authorizeUrl: Option.Option<string>;
}

/**
 * Matches the `url` parameter of an `X-GitHub-SSO` header, such as
 * `required; url=https://github.com/orgs/acme/sso?authorization_request=…`, in any case, with or
 * without quotes. The value ends at whitespace, a semicolon, or a quote.
 */
const SSO_URL_PARAMETER = /(?:^|[\s;])url\s*=\s*"?([^\s;"]+)/iu;

const httpsUrl = (candidate: string): Option.Option<string> =>
  URL.canParse(candidate) && new URL(candidate).protocol === "https:"
    ? Option.some(candidate)
    : Option.none();

/**
 * Returns the SAML single sign-on refusal of `response`: a 403 with a non-blank `X-GitHub-SSO`
 * header, which GitHub sends when the token isn't authorized for the organization. The link is
 * the header's first `url` parameter, without the trailing comma that separates the values of a
 * repeated header, if it's an HTTPS URL.
 */
export const ssoRefusal = (
  response: HttpClientResponse.HttpClientResponse,
): Option.Option<SsoRefusal> => {
  const header = response.headers["x-github-sso"]?.trim() ?? "";
  if (response.status !== 403 || header === "") return Option.none();
  const parameter = Option.fromNullishOr(SSO_URL_PARAMETER.exec(header)?.[1]);
  return Option.some({
    authorizeUrl: Option.flatMap(parameter, (value) => httpsUrl(value.replace(/,+$/u, ""))),
  });
};

const ErrorBody = Schema.Struct({ message: Schema.NonEmptyString });
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

export const gitHubReason = (
  failure: GitHubApiError,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<Option.Option<string>> =>
  Option.match(ssoRefusal(response), {
    onNone: () =>
      response.json.pipe(
        Effect.map((body) => Option.map(decodeErrorBody(body), ({ message }) => message)),
        Effect.catch((error) =>
          Effect.logDebug("GitHub's error response has no JSON body to read a reason from", {
            operation: failure.operation,
            message: error.message,
          }).pipe(Effect.as(Option.none<string>())),
        ),
      ),
    onSome: () =>
      Effect.logDebug("Left GitHub's message out of a SAML single sign-on refusal", {
        operation: failure.operation,
      }).pipe(Effect.as(Option.none<string>())),
  });

export const appendReason = (failure: GitHubApiError, reason: Option.Option<string>) =>
  Option.match(reason, {
    onNone: () => failure,
    onSome: (message) =>
      GitHubApiError.make({
        operation: failure.operation,
        status: failure.status,
        message: `${failure.message}: ${message}`,
      }),
  });

/**
 * Returns `failure` with the `message` field of GitHub's error response appended, for example
 * `The permissions requested are not granted to this installation.`. Returns `failure`
 * unchanged if the body has no such field, or if the response is a SAML single sign-on refusal,
 * which `statusError` already explains.
 */
export const withGitHubReason = (
  failure: GitHubApiError,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<GitHubApiError> =>
  gitHubReason(failure, response).pipe(Effect.map((reason) => appendReason(failure, reason)));

export const invalidResponse = (operation: GitHubOperation, detail: string) =>
  InvalidGitHubResponseError.make({
    operation,
    message: "GitHub returned a response in an unexpected format",
    detail,
  });

type Headers = HttpClientResponse.HttpClientResponse["headers"];

const parseInteger = (value: string | undefined): Option.Option<number> => {
  if (value === undefined || !/^\d+$/u.test(value)) return Option.none();
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Option.some(parsed) : Option.none();
};

export const retryAfterMillis = (value: string | undefined, now: number): Option.Option<number> => {
  const seconds = parseInteger(value);
  if (Option.isSome(seconds)) return Option.some(now + seconds.value * 1_000);
  if (value === undefined) return Option.none();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Option.some(parsed) : Option.none();
};

export const rateLimitResetMillis = (
  headers: Headers,
  threshold: number,
): Option.Option<number> => {
  const remaining = parseInteger(headers["x-ratelimit-remaining"]);
  const reset = parseInteger(headers["x-ratelimit-reset"]);
  return Option.isSome(remaining) && remaining.value <= threshold && Option.isSome(reset)
    ? Option.some(reset.value * 1_000)
    : Option.none();
};

export const pollIntervalMillis = (headers: Headers, now: number): Option.Option<number> =>
  Option.map(parseInteger(headers["x-poll-interval"]), (seconds) => now + seconds * 1_000);

const latestEpoch = (candidates: ReadonlyArray<Option.Option<number>>): Option.Option<number> => {
  const epochs = candidates.flatMap((candidate) =>
    Option.match(candidate, { onNone: () => [], onSome: (value) => [value] }),
  );
  return epochs.length === 0 ? Option.none() : Option.some(Math.max(...epochs));
};

/** Returns the epoch milliseconds when GitHub allows the next request, from `retry-after` or an exhausted primary rate limit. */
export const rateLimitRetryEpoch = (headers: Headers, now: number): Option.Option<number> =>
  latestEpoch([retryAfterMillis(headers["retry-after"], now), rateLimitResetMillis(headers, 0)]);

const statusMessage = (response: HttpClientResponse.HttpClientResponse) => {
  const status = `GitHub returned HTTP status ${response.status}`;
  return Option.match(ssoRefusal(response), {
    onNone: () => status,
    onSome: ({ authorizeUrl }) => {
      const required = `${status}: the organization requires SAML single sign-on for this token.`;
      return Option.match(authorizeUrl, {
        onNone: () => required,
        onSome: (url) =>
          `${required} Open ${url} to authorize it; the link expires after one hour.`,
      });
    },
  });
};

/**
 * Returns the typed error for a non-2xx GitHub response: `GitHubRateLimitError` for a 403 or 429
 * with a known retry time, otherwise `GitHubApiError`. The message of a SAML single sign-on
 * refusal says so, with GitHub's link to authorize the token when the response has one.
 */
export const statusError = (
  operation: GitHubOperation,
  response: HttpClientResponse.HttpClientResponse,
  now: number,
): GitHubApiError | GitHubRateLimitError => {
  const retryAt = Option.flatMap(rateLimitRetryEpoch(response.headers, now), DateTime.make);
  return (response.status === 403 || response.status === 429) && Option.isSome(retryAt)
    ? GitHubRateLimitError.make({
        operation,
        retryAt: retryAt.value,
        message: "GitHub API rate limit exceeded",
      })
    : GitHubApiError.make({
        operation,
        status: Option.some(response.status),
        message: statusMessage(response),
      });
};

/** Returns the `rel="next"` URL from a Link header, if GitHub has more pages. */
export const nextPageUrl = (link: string | undefined): Option.Option<string> => {
  if (link === undefined) return Option.none();
  const match = /<(?<url>[^>]+)>;\s*rel="next"/u.exec(link);
  return Option.fromNullishOr(match?.groups?.["url"]);
};
