import { assert, it } from "@effect/vitest";
import { GitHubItemNumber } from "../src/item.ts";
import { jsonKey } from "@usine/core/json-key";
import { CommitSha } from "@usine/core/repository";
import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { GitHubMerges } from "../src/merge.ts";
import { head, identityLayer, json, repository } from "./checks/support.ts";

const refusal = (message: string, status: number) =>
  new Response(jsonKey({ message }), {
    status,
    headers: { "content-type": "application/json" },
  });

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: Schema.Json;
}

const mergesWith = (sent: Array<Sent>, respond: (request: Sent) => Response) =>
  GitHubMerges.layer.pipe(
    Layer.provide(identityLayer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const bytes = request.body._tag === "Uint8Array" ? request.body.body : undefined;
            const body =
              bytes === undefined
                ? null
                : yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
                    new TextDecoder().decode(bytes),
                  ).pipe(Effect.orDie);
            const recorded = { method: request.method, url: request.url, body };
            sent.push(recorded);
            return HttpClientResponse.fromWeb(request, respond(recorded));
          }),
        ),
      ),
    ),
  );

const pullRequest = GitHubItemNumber.make(42);

/** Answers the merge state query with `pullRequest` fields over an open, mergeable pull request. */
const mergeState = (fields: Record<string, Schema.Json> = {}) =>
  json({
    data: {
      repository: {
        mergeCommitAllowed: false,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        deleteBranchOnMerge: true,
        pullRequest: {
          state: "OPEN",
          isDraft: false,
          headRefName: "changeset-release/main",
          headRefOid: head,
          headRef: { target: { oid: head } },
          isCrossRepository: false,
          mergeable: "MERGEABLE",
          statusCheckRollup: { state: "SUCCESS" },
          ...fields,
        },
      },
    },
  });

it.effect("reads the merge state of a pull request and the methods its repository allows", () =>
  Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    const candidate = yield* merges.candidate(repository, pullRequest);
    assert.deepInclude(candidate, {
      state: "open",
      draft: false,
      headBranch: "changeset-release/main",
      head,
      branchHead: head,
      crossRepository: false,
      mergeable: "mergeable",
      checks: "success",
      deleteBranchOnMerge: true,
    });
    assert.deepStrictEqual(candidate.methods, ["squash", "rebase"]);
  }).pipe(Effect.provide(mergesWith([], () => mergeState()))),
);

const moved = CommitSha.make("c".repeat(40));

const checkRun = (slug: string, status: string, conclusion: string | null): Schema.Json => ({
  __typename: "CheckRun",
  status,
  conclusion,
  checkSuite: { app: { slug } },
});
const rollup = (state: string, nodes: ReadonlyArray<Schema.Json>): Schema.Json => ({
  state,
  contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...nodes] },
});

it.effect.each([
  { fields: { statusCheckRollup: null }, read: { checks: "none" } },
  { fields: { statusCheckRollup: { state: "PENDING" } }, read: { checks: "pending" } },
  { fields: { statusCheckRollup: { state: "EXPECTED" } }, read: { checks: "pending" } },
  { fields: { statusCheckRollup: { state: "FAILURE" } }, read: { checks: "failure" } },
  { fields: { statusCheckRollup: { state: "ERROR" } }, read: { checks: "failure" } },
  { fields: { mergeable: "CONFLICTING" }, read: { mergeable: "conflicting" } },
  { fields: { mergeable: "UNKNOWN" }, read: { mergeable: "unknown" } },
  { fields: { state: "MERGED" }, read: { state: "merged" } },
  { fields: { state: "CLOSED" }, read: { state: "closed" } },
  { fields: { isDraft: true }, read: { draft: true } },
  { fields: { isCrossRepository: true }, read: { crossRepository: true } },
  { fields: { headRef: { target: { oid: moved } } }, read: { head, branchHead: moved } },
  { fields: { headRef: null }, read: { head, branchHead: head } },
  {
    fields: {
      statusCheckRollup: rollup("FAILURE", [
        checkRun("usine-basaltbytes", "COMPLETED", "FAILURE"),
        checkRun("github-actions", "COMPLETED", "SUCCESS"),
      ]),
    },
    read: { checks: "success" },
  },
  {
    fields: {
      statusCheckRollup: rollup("PENDING", [
        checkRun("usine-basaltbytes", "IN_PROGRESS", null),
        checkRun("github-actions", "COMPLETED", "SUCCESS"),
      ]),
    },
    read: { checks: "success" },
  },
  {
    fields: {
      statusCheckRollup: rollup("FAILURE", [
        checkRun("usine-basaltbytes", "COMPLETED", "FAILURE"),
        checkRun("github-actions", "COMPLETED", "FAILURE"),
      ]),
    },
    read: { checks: "failure" },
  },
  {
    fields: {
      statusCheckRollup: rollup("PENDING", [
        checkRun("usine-basaltbytes", "COMPLETED", "SUCCESS"),
        checkRun("github-actions", "IN_PROGRESS", null),
      ]),
    },
    read: { checks: "pending" },
  },
] as const)("reads $fields as $read", ({ fields, read }) =>
  Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    const candidate = yield* merges.candidate(repository, pullRequest);
    assert.deepInclude(candidate, read);
  }).pipe(Effect.provide(mergesWith([], () => mergeState(fields)))),
);

it.effect("merges at the head that the caller read and returns the merge commit", () => {
  const sent: Array<Sent> = [];
  const merged = CommitSha.make("b".repeat(40));
  return Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    const commit = yield* merges.merge(repository, pullRequest, head, "squash");
    assert.strictEqual(commit, merged);
    const [request] = sent;
    assert.strictEqual(request?.method, "PUT");
    assert.strictEqual(
      request?.url,
      "https://api.github.com/repos/basaltbytes/usine/pulls/42/merge",
    );
    assert.deepStrictEqual(request?.body, { sha: head, merge_method: "squash" });
  }).pipe(Effect.provide(mergesWith(sent, () => json({ sha: merged, merged: true }))));
});

it.effect("fails with GitHub's reason when GitHub refuses the merge", () =>
  Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    const error = yield* Effect.flip(merges.merge(repository, pullRequest, head, "merge"));
    assert.strictEqual(error._tag, "GitHubMergeRefusedError");
    assert.strictEqual(error.message, "Head branch was modified. Review and try the merge again.");
  }).pipe(
    Effect.provide(
      mergesWith([], () =>
        refusal("Head branch was modified. Review and try the merge again.", 409),
      ),
    ),
  ),
);

/** Answers whether `branch` is the default branch and how many open pull requests it is the base of. */
const branchUse = (defaultBranch: string, bases: number) =>
  json({
    data: {
      repository: {
        defaultBranchRef: { name: defaultBranch },
        pullRequests: { totalCount: bases },
      },
    },
  });
const branch = (sha: CommitSha, isProtected = false) =>
  json({ name: "usine/issue-1353", commit: { sha }, protected: isProtected });
const graphql = "https://api.github.com/graphql";

it.effect("deletes a branch at the merged head, and reports a branch that no longer exists", () => {
  const sent: Array<Sent> = [];
  return Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    const deleted = yield* merges.deleteBranch(repository, "usine/issue-1353", head);
    const gone = yield* merges.deleteBranch(repository, "gone", head);
    assert.isTrue(deleted);
    assert.isFalse(gone);
    assert.deepStrictEqual(
      sent.map(({ method, url }) => [method, url]),
      [
        ["POST", graphql],
        ["GET", "https://api.github.com/repos/basaltbytes/usine/branches/usine/issue-1353"],
        [
          "DELETE",
          "https://api.github.com/repos/basaltbytes/usine/git/refs/heads/usine/issue-1353",
        ],
        ["POST", graphql],
        ["GET", "https://api.github.com/repos/basaltbytes/usine/branches/gone"],
      ],
    );
  }).pipe(
    Effect.provide(
      mergesWith(sent, ({ method, url }) =>
        url === graphql
          ? branchUse("main", 0)
          : url.endsWith("/gone")
            ? refusal("Not Found", 404)
            : method === "GET"
              ? branch(head)
              : new Response(null, { status: 204 }),
      ),
    ),
  );
});

it.effect.each([
  {
    keeps: "a branch that moved past the merged head",
    use: () => branchUse("main", 0),
    found: () => branch(moved),
  },
  {
    keeps: "the default branch",
    use: () => branchUse("usine/issue-1353", 0),
    found: () => branch(head),
  },
  {
    keeps: "a protected branch",
    use: () => branchUse("main", 0),
    found: () => branch(head, true),
  },
  {
    keeps: "the base of an open pull request",
    use: () => branchUse("main", 2),
    found: () => branch(head),
  },
])("keeps $keeps", ({ use, found }) => {
  const sent: Array<Sent> = [];
  return Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    const deleted = yield* merges.deleteBranch(repository, "usine/issue-1353", head);
    assert.isFalse(deleted);
    assert.notInclude(
      sent.map(({ method }) => method),
      "DELETE",
    );
  }).pipe(
    Effect.provide(
      mergesWith(sent, ({ method, url }) =>
        url === graphql ? use() : method === "GET" ? found() : new Response(null, { status: 204 }),
      ),
    ),
  );
});

it.effect("asks GitHub which open pull requests the branch is the base of", () => {
  const sent: Array<Sent> = [];
  return Effect.gen(function* () {
    const merges = yield* GitHubMerges;
    yield* merges.deleteBranch(repository, "usine/issue-1353", head);
    const [query] = sent;
    assert.deepInclude(query?.body, {
      variables: { owner: "basaltbytes", name: "usine", branch: "usine/issue-1353" },
    });
  }).pipe(Effect.provide(mergesWith(sent, () => branchUse("main", 1))));
});
