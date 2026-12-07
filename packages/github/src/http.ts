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

const ErrorBody = Schema.Struct({ message: Schema.NonEmptyString });
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

/**
 * Returns `failure` with the `message` field of GitHub's error response appended, for example
 * `The permissions requested are not granted to this installation.`. Returns `failure`
 * unchanged if the body has no such field.
 */
export const withGitHubReason = (
  failure: GitHubApiError,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<GitHubApiError> =>
  response.json.pipe(
    Effect.map((body) =>
      Option.match(decodeErrorBody(body), {
        onNone: () => failure,
        onSome: ({ message }) =>
          GitHubApiError.make({
            operation: failure.operation,
            status: failure.status,
            message: `${failure.message}: ${message}`,
          }),
      }),
    ),
    Effect.catch((error) =>
      Effect.logDebug("GitHub's error response has no JSON body to read a reason from", {
        operation: failure.operation,
        message: error.message,
      }).pipe(Effect.as(failure)),
    ),
  );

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

/** Returns the typed error for a non-2xx GitHub response: `GitHubRateLimitError` for a 403 or 429 with a known retry time, otherwise `GitHubApiError`. */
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
        message: `GitHub returned HTTP status ${response.status}`,
      });
};

/** Returns the `rel="next"` URL from a Link header, if GitHub has more pages. */
export const nextPageUrl = (link: string | undefined): Option.Option<string> => {
  if (link === undefined) return Option.none();
  const match = /<(?<url>[^>]+)>;\s*rel="next"/u.exec(link);
  return Option.fromNullishOr(match?.groups?.["url"]);
};
