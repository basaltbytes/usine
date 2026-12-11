import { DateTime, Option, Schema } from "effect";
import { GitHubApiError, type GitHubTokenUnavailableError } from "./error.ts";

/** The HTTP statuses of a GitHub refusal that an access problem can explain. */
const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

const TOKEN_UNAVAILABLE: GitHubTokenUnavailableError["_tag"] = "GitHubTokenUnavailableError";

/** A failure that `isAccessRefusal` classifies: its error tag, and its HTTP status, if any. */
export interface RefusalFacts {
  readonly errorTag: string;
  readonly status?: number;
}

/**
 * Whether GitHub refused a request in a way that an access problem can explain: the App's
 * installation or permissions refused it, or GitHub answered 401, 403, or 404.
 */
export const isAccessRefusal = ({ errorTag, status }: RefusalFacts): boolean =>
  errorTag === "InstallationDiscoveryError" ||
  errorTag === "AppPermissionError" ||
  (errorTag === "GitHubApiError" && status !== undefined && REFUSED_STATUSES.has(status));

/**
 * Whether a failure comes from the personal identity's GitHub token, which every request of the
 * instance shares.
 */
export const isTokenUnavailable = ({ errorTag }: Pick<RefusalFacts, "errorTag">): boolean =>
  errorTag === TOKEN_UNAVAILABLE;

/**
 * Whether a request that failed with `facts` got a token: GitHub answered it. A failure of the
 * token itself, and a `GitHubApiError` without a status, which GitHub didn't answer, show that it
 * didn't.
 */
export const failureGotToken = ({ errorTag, status }: RefusalFacts): boolean =>
  !isTokenUnavailable({ errorTag }) && (errorTag !== "GitHubApiError" || status !== undefined);

/** Returns the latest requested backoff time, or `None` to use the configured interval. */
export const latestPollAt = (
  values: ReadonlyArray<Option.Option<DateTime.Utc>>,
): Option.Option<DateTime.Utc> => {
  const epochs = values.flatMap((value) =>
    Option.match(value, {
      onNone: () => [],
      onSome: (dateTime) => [DateTime.toEpochMillis(dateTime)],
    }),
  );
  return epochs.length === 0 ? Option.none() : DateTime.make(Math.max(...epochs));
};

const isGitHubApiError = Schema.is(GitHubApiError);

/** The HTTP status of a GitHub answer that failed, as the optional field of a failure record. */
export const failureStatus = (error: { readonly _tag: string }): { readonly status?: number } =>
  isGitHubApiError(error)
    ? Option.match(error.status, { onNone: () => ({}), onSome: (status) => ({ status }) })
    : {};

/** The fields of a failed GitHub request that `failureLogFields` reads. */
export interface LoggedFailure {
  readonly _tag: string;
  readonly message: string;
  readonly operation?: string;
  readonly detail?: string;
}

/**
 * Returns safe log fields for a failed GitHub request: its tag and message, with the operation of
 * a GitHub error in the message, and the first 500 characters of an invalid response's detail.
 */
export const failureLogFields = (error: LoggedFailure) => {
  const common = { errorTag: error._tag, message: error.message };
  if (error._tag === "InvalidGitHubResponseError" && error.detail !== undefined) {
    const detail = error.detail.slice(0, 500);
    return {
      ...common,
      operation: error.operation,
      detail,
      message: `${error.operation}: ${error.message}: ${detail}`,
    };
  }
  if (
    (error._tag === "GitHubApiError" ||
      error._tag === "GitHubRateLimitError" ||
      error._tag === "GitHubItemNotFoundError") &&
    error.operation !== undefined
  ) {
    return {
      ...common,
      operation: error.operation,
      message: `${error.operation}: ${error.message}`,
    };
  }
  return common;
};
