import { assert, it } from "@effect/vitest";
import { ItemNumber } from "@usine/core/item";
import { Effect } from "effect";
import { GitHubChecks } from "../../src/checks.ts";
import { head, json, repository, withClient, withClientRequest } from "./support.ts";

it.effect.each([
  { mergeable: "CONFLICTING", rollup: null, expected: "conflict" },
  { mergeable: "MERGEABLE", rollup: null, expected: "pending" },
  { mergeable: "CONFLICTING", rollup: "PENDING", expected: "pending" },
  { mergeable: "CONFLICTING", rollup: "SUCCESS", expected: "success" },
  { mergeable: "MERGEABLE", rollup: "FAILURE", expected: "failure" },
  { mergeable: "MERGEABLE", rollup: "ERROR", expected: "failure" },
])("reads $mergeable with check rollup $rollup as $expected", ({ mergeable, rollup, expected }) =>
  Effect.gen(function* () {
    const snapshot = yield* (yield* GitHubChecks).snapshot(repository, ItemNumber.make(815));
    assert.strictEqual(snapshot.head, head);
    assert.strictEqual(snapshot.pullRequestState, "open");
    assert.strictEqual(snapshot.state, expected);
  }).pipe(
    Effect.provide(
      withClient(() =>
        json({
          data: {
            repository: {
              pullRequest: {
                state: "OPEN",
                headRefOid: head,
                headRef: { target: { oid: head } },
                mergeable,
                statusCheckRollup: rollup === null ? null : { state: rollup },
              },
            },
          },
        }),
      ),
    ),
  ),
);

it.effect(
  "waits for a lagging pull request head with old rollup SUCCESS before accepting its checks",
  () =>
    Effect.gen(function* () {
      const snapshot = yield* (yield* GitHubChecks).snapshot(repository, ItemNumber.make(815));
      assert.strictEqual(snapshot.head, head);
      assert.strictEqual(snapshot.state, "pending");
    }).pipe(
      Effect.provide(
        withClient(() =>
          json({
            data: {
              repository: {
                pullRequest: {
                  state: "OPEN",
                  headRefOid: "b".repeat(40),
                  headRef: { target: { oid: head } },
                  mergeable: "CONFLICTING",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              },
            },
          }),
        ),
      ),
    ),
);

it.effect.each([
  { state: "CLOSED", headRef: null, expected: "closed" },
  { state: "MERGED", headRef: { target: null }, expected: "merged" },
] as const)(
  "reads a $state pull request whose branch target is $headRef as $expected at its head",
  ({ state, headRef, expected }) =>
    Effect.gen(function* () {
      const snapshot = yield* (yield* GitHubChecks).snapshot(repository, ItemNumber.make(815));
      assert.strictEqual(snapshot.head, head);
      assert.strictEqual(snapshot.pullRequestState, expected);
      assert.strictEqual(snapshot.state, "success");
    }).pipe(
      Effect.provide(
        withClient(() =>
          json({
            data: {
              repository: {
                pullRequest: {
                  state,
                  headRefOid: head,
                  headRef,
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              },
            },
          }),
        ),
      ),
    ),
);

const checkRun = (slug: string, status: string, conclusion: string | null) => ({
  __typename: "CheckRun",
  status,
  conclusion,
  checkSuite: { app: { slug } },
});

it.effect.each([
  {
    case: "a pending usine check run",
    rollup: "PENDING",
    contexts: [
      checkRun("github-actions", "COMPLETED", "SUCCESS"),
      checkRun("usine-basaltbytes", "IN_PROGRESS", null),
    ],
    expected: "success",
  },
  {
    case: "a failed usine check run",
    rollup: "FAILURE",
    contexts: [
      checkRun("github-actions", "COMPLETED", "SUCCESS"),
      { __typename: "StatusContext", state: "SUCCESS" },
      checkRun("usine-basaltbytes", "COMPLETED", "FAILURE"),
    ],
    expected: "success",
  },
  {
    case: "a usine check run beside a pending job",
    rollup: "PENDING",
    contexts: [
      checkRun("github-actions", "QUEUED", null),
      checkRun("usine-basaltbytes", "COMPLETED", "FAILURE"),
    ],
    expected: "pending",
  },
  {
    case: "a usine check run beside a failed status",
    rollup: "FAILURE",
    contexts: [
      { __typename: "StatusContext", state: "ERROR" },
      checkRun("usine-basaltbytes", "IN_PROGRESS", null),
    ],
    expected: "failure",
  },
  {
    case: "only a usine check run",
    rollup: "PENDING",
    contexts: [checkRun("usine-basaltbytes", "IN_PROGRESS", null)],
    expected: "pending",
  },
  {
    case: "a failed check run of another app",
    rollup: "FAILURE",
    contexts: [checkRun("other-app", "COMPLETED", "TIMED_OUT")],
    expected: "failure",
  },
  {
    case: "a usine check run beside a failed job",
    rollup: "FAILURE",
    contexts: [
      checkRun("github-actions", "COMPLETED", "FAILURE"),
      checkRun("usine-basaltbytes", "COMPLETED", "SUCCESS"),
    ],
    expected: "failure",
  },
])(
  "leaves the check runs that usine posted out of the CI state: $case",
  ({ rollup, contexts, expected }) =>
    Effect.gen(function* () {
      const snapshot = yield* (yield* GitHubChecks).snapshot(repository, ItemNumber.make(815));
      assert.strictEqual(snapshot.state, expected);
    }).pipe(
      Effect.provide(
        withClient(() =>
          json({
            data: {
              repository: {
                pullRequest: {
                  state: "OPEN",
                  headRefOid: head,
                  headRef: { target: { oid: head } },
                  mergeable: "MERGEABLE",
                  statusCheckRollup: {
                    state: rollup,
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: contexts,
                    },
                  },
                },
              },
            },
          }),
        ),
      ),
    ),
);

const succeededJobs = (count: number) =>
  Array.from({ length: count }, () => checkRun("github-actions", "COMPLETED", "SUCCESS"));

it.effect.each([
  {
    case: "a failed usine check run on a later page",
    first: succeededJobs(100),
    later: [checkRun("usine-basaltbytes", "COMPLETED", "FAILURE"), ...succeededJobs(3)],
    expected: "success",
  },
  {
    case: "a failed job on a later page beside a usine check run",
    first: [checkRun("usine-basaltbytes", "COMPLETED", "FAILURE"), ...succeededJobs(99)],
    later: [checkRun("github-actions", "COMPLETED", "FAILURE")],
    expected: "failure",
  },
])(
  "reads every page of the head's checks before it leaves usine's out: $case",
  ({ first, later, expected }) => {
    const pages: Array<unknown> = [];
    return Effect.gen(function* () {
      const snapshot = yield* (yield* GitHubChecks).snapshot(repository, ItemNumber.make(815));
      assert.strictEqual(snapshot.state, expected);
      assert.deepStrictEqual(pages, [
        { owner: "basaltbytes", name: "usine", head, after: "page-1" },
      ]);
    }).pipe(
      Effect.provide(
        withClientRequest((body) => {
          if (body.query.includes("object(oid: $head)")) {
            pages.push(body.variables);
            return json({
              data: {
                repository: {
                  object: {
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: "page-2" },
                        nodes: later,
                      },
                    },
                  },
                },
              },
            });
          }
          return json({
            data: {
              repository: {
                pullRequest: {
                  state: "OPEN",
                  headRefOid: head,
                  headRef: { target: { oid: head } },
                  mergeable: "MERGEABLE",
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      pageInfo: { hasNextPage: true, endCursor: "page-1" },
                      nodes: first,
                    },
                  },
                },
              },
            },
          });
        }),
      ),
    );
  },
);
