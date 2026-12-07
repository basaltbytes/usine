import type { CommitSha } from "@usine/core/repository";
import { Effect, Option, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { FAILED_CONCLUSIONS } from "./actions-log.ts";
import { queryGraphql } from "./graphql.ts";
import type { GitHubIdentity, GitHubToken } from "./identity/identity.ts";
import type { AppSlug } from "./installation.ts";

const ROLLUP_CONTEXT_LIMIT = 100;
const RollupContext = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal("CheckRun"),
    status: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
    checkSuite: Schema.NullOr(
      Schema.Struct({ app: Schema.NullOr(Schema.Struct({ slug: Schema.String })) }),
    ),
  }),
  Schema.Struct({ __typename: Schema.Literal("StatusContext"), state: Schema.String }),
]);
type RollupContext = typeof RollupContext.Type;

/** Returns whether `context` is a check run that one of the Apps `slugs` posted. */
const postedBy = (slugs: ReadonlyArray<AppSlug>) => (context: RollupContext | null) =>
  context?.__typename === "CheckRun" &&
  slugs.some((slug) => context.checkSuite?.app?.slug === slug);

/**
 * Returns the rollup state of `contexts` in GitHub's terms: `FAILURE` when one failed, else
 * `PENDING` when one hasn't completed, else `SUCCESS`, or `undefined` without a context.
 */
const rollupState = (contexts: ReadonlyArray<RollupContext>): string | undefined => {
  if (contexts.length === 0) return undefined;
  const states = contexts.map((context) => {
    if (context.__typename === "StatusContext")
      return context.state === "ERROR" || context.state === "FAILURE"
        ? "FAILURE"
        : context.state === "SUCCESS"
          ? "SUCCESS"
          : "PENDING";
    if (context.status !== "COMPLETED") return "PENDING";
    return context.conclusion !== null && FAILED_CONCLUSIONS.has(context.conclusion.toLowerCase())
      ? "FAILURE"
      : "SUCCESS";
  });
  return states.includes("FAILURE")
    ? "FAILURE"
    : states.includes("PENDING")
      ? "PENDING"
      : "SUCCESS";
};

const RollupContexts = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
  nodes: RollupContext.pipe(Schema.NullOr, Schema.Array),
});
type RollupContexts = typeof RollupContexts.Type;
/** The schema that decodes `STATUS_CHECK_ROLLUP_FIELDS`. */
export const StatusCheckRollup = Schema.Struct({
  state: Schema.String,
  contexts: Schema.optionalKey(RollupContexts),
});
const ROLLUP_CONTEXTS_FIELDS = `pageInfo { hasNextPage endCursor }
          nodes {
            __typename
            ... on CheckRun { status conclusion checkSuite { app { slug } } }
            ... on StatusContext { state }
          }`;

/** The GraphQL field of a commit's rollup state with the first page of its contexts. */
export const STATUS_CHECK_ROLLUP_FIELDS = `statusCheckRollup {
        state
        contexts(first: ${ROLLUP_CONTEXT_LIMIT}) {
          ${ROLLUP_CONTEXTS_FIELDS}
        }
      }`;

const CommitRollupContexts = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        Schema.Struct({
          statusCheckRollup: Schema.Struct({ contexts: RollupContexts }).pipe(
            Schema.NullOr,
            Schema.optionalKey,
          ),
        }),
      ),
    }),
  ),
});
/** Reads the rollup contexts of a commit after the cursor `after`. */
const ROLLUP_CONTEXTS_QUERY = `query($owner: String!, $name: String!, $head: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $head) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: ${ROLLUP_CONTEXT_LIMIT}, after: $after) {
            ${ROLLUP_CONTEXTS_FIELDS}
          }
        }
      }
    }
  }
}`;

/** The HTTP client and the GitHub identity that read a rollup. */
interface RollupReader {
  readonly http: HttpClient.HttpClient;
  readonly identity: GitHubIdentity["Service"];
}

/**
 * Returns the contexts of the rollup of `head` that follow the first page, `contexts`.
 * Returns `None` when GitHub no longer reports the rollup of `head`.
 */
const remainingContexts = Effect.fn("CiRollup.remainingContexts")(function* (
  { http }: RollupReader,
  token: GitHubToken,
  repository: { readonly owner: string; readonly name: string },
  head: CommitSha,
  contexts: RollupContexts,
) {
  const nodes: Array<RollupContext | null> = [];
  let page = contexts.pageInfo;
  while (page.hasNextPage && page.endCursor !== null) {
    const result = yield* queryGraphql(
      http,
      token,
      "read-ci-checks",
      ROLLUP_CONTEXTS_QUERY,
      { ...repository, head, after: page.endCursor },
      CommitRollupContexts,
    );
    const next = result.repository?.object?.statusCheckRollup?.contexts;
    if (next === undefined) return Option.none<ReadonlyArray<RollupContext | null>>();
    nodes.push(...next.nodes);
    page = next.pageInfo;
  }
  return Option.some<ReadonlyArray<RollupContext | null>>(nodes);
});

/**
 * Returns the rollup state of the checks of `head` without the check runs of usine's own Apps, so
 * that a check run of usine's own never holds or fails a CI wait or a merge. Reads every page of a
 * rollup that hasn't succeeded, unless usine has no App of its own.
 */
export const ciRollupState = Effect.fn("CiRollup.state")(function* (
  reader: RollupReader,
  token: GitHubToken,
  repository: { readonly owner: string; readonly name: string },
  head: CommitSha,
  rollup: typeof StatusCheckRollup.Type | null,
) {
  if (rollup === null) return undefined;
  const { ownApps } = yield* reader.identity.checkRuns;
  const contexts = rollup.contexts;
  if (contexts === undefined || rollup.state === "SUCCESS" || ownApps.length === 0)
    return rollup.state;
  const remaining = yield* remainingContexts(reader, token, repository, head, contexts);
  if (Option.isNone(remaining)) {
    yield* Effect.logWarning(
      "Read only the first page of the head's checks; its CI state includes usine's check runs",
      { head, read: contexts.nodes.length },
    );
    return rollup.state;
  }
  const nodes = [...contexts.nodes, ...remaining.value];
  if (!nodes.some(postedBy(ownApps))) return rollup.state;
  const others = nodes.filter(
    (node): node is RollupContext => node !== null && !postedBy(ownApps)(node),
  );
  const state = rollupState(others);
  yield* Effect.logInfo("Left out the check runs that usine posted from the CI state", {
    head,
    rollup: rollup.state,
    state: state ?? "none",
    contexts: nodes.length,
  });
  return state;
});
