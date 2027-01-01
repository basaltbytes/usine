import { brainView } from "@usine/api/brain";
import { catalog } from "@usine/agents/harness";
import { BillingPool } from "@usine/core/agent/pool";
import { AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ParentSession,
  PoolRateLimitsUpdated,
  RateLimitsSnapshot,
  RateLimitWindow,
} from "@usine/core/agent/session";
import { DateTime, Option, Schema } from "effect";
import { assert, it } from "@effect/vitest";
import { PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalDecision } from "@usine/core/run/approval";
import { AgentFailureView } from "@usine/api/run";
import { WorkerCredentialHolder, WorkerName } from "@usine/core/worker";
import { CapacityGroup } from "@usine/core/attempt";
import { CapacityWait } from "@usine/engine/engine";
import { capacityNeeds } from "../src/operator/capacity.ts";
import { type KnownNeedView, PullRequestGrowth } from "@usine/api/needs";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { ItemKey, ItemRef, sourceItemKey } from "@usine/core/item";
import {
  ApprovalFact,
  CycleBudgetFact,
  type GitHubAccessFact,
  NeedFact,
  PoolLimitFact,
  RunFailureFact,
  SourceFailureFact,
} from "../src/operator/needs/fact.ts";
import { AttentionKey, AttentionRevision } from "@usine/core/attention";
import {
  attentionAudiences,
  attentionKey,
  partitionNeeds,
  poolLimitNeeds,
} from "../src/operator/attention.ts";
import { accessNeeds } from "../src/operator/github-access/projection.ts";
import { InstanceScope } from "@usine/core/access";
import { GitHubAccount } from "@usine/github/account";
import {
  type AccessProblem,
  AppCredentialsRejected,
  AppInstallationRequested,
  AppPermissionsMissing,
} from "@usine/github/diagnosis";
import { AppId } from "@usine/github/github-app";
import { sizeOf } from "./support/pull-request-size.ts";
import { accessReport, ownedByOtherAccount, personalApp } from "./support/github-access.ts";

// Encoding a need as a fact drops the fields that complete it.
// @effect-diagnostics-next-line schemaSync:off
const encodeFact = Schema.encodeSync(NeedFact);
// @effect-diagnostics-next-line schemaSync:off
const decodeFact = Schema.decodeSync(NeedFact);

/** Returns the fact of each of `needs`: the need without the fields that complete it. */
const facts = (needs: ReadonlyArray<KnownNeedView>): ReadonlyArray<NeedFact> =>
  needs.map((need) => decodeFact(encodeFact(need)));

/** Returns the facts of the needs that `partitionNeeds` shows and those that it dismisses. */
const partition = (
  needs: ReadonlyArray<NeedFact>,
  acknowledgements: ReadonlyArray<AttentionKey>,
) => {
  const { needsYou, dismissedNeeds } = partitionNeeds(needs, acknowledgements, []);
  return { needsYou: facts(needsYou), dismissedNeeds: facts(dismissedNeeds) };
};

it("shows a changed source failure again and ignores acknowledgements of a different entry", () => {
  const failure = SourceFailure.make({
    key: "label:test/project:ready",
    code: "github.label_not_created",
    data: { repository: "test/project", label: "ready", message: "Could not create label" },
    severity: "warning",
    title: "Label ready not created in test/project",
    message: "usine couldn't create the label ready in test/project: Could not create label",
    repository: Option.some(RepositoryName.make("test/project")),
    loop: Option.none(),
    repairs: [],
    cause: Option.none(),
  });
  const original = SourceFailureFact.make({
    id: "source-failure:github:label:test/project:ready",
    source: PluginName.make("github"),
    failure,
  });
  const acknowledged = [attentionKey(original)];
  assert.deepStrictEqual(partition([original], acknowledged), {
    needsYou: [],
    dismissedNeeds: [original],
  });
  for (const changed of [
    SourceFailure.make({
      ...failure,
      data: { ...failure.data, message: "Label permission denied" },
    }),
    SourceFailure.make({ ...failure, message: "usine couldn't create the label ready: denied" }),
    SourceFailure.make({ ...failure, severity: "error" }),
  ]) {
    const need = SourceFailureFact.make({ ...original, failure: changed });
    assert.deepStrictEqual(partition([need], acknowledged), {
      needsYou: [need],
      dismissedNeeds: [],
    });
  }
  const other = SourceFailureFact.make({ ...original, id: "another-failure" });
  assert.deepStrictEqual(partition([other], acknowledged).needsYou, [other]);
  assert.deepStrictEqual(partition([original], []).needsYou, [original]);
});

it("keeps a GitHub access dismissal through GitHub's wording and times, until the problem names something else", () => {
  const entry = (problem: AccessProblem): GitHubAccessFact => {
    const [found] = accessNeeds(Option.some(accessReport([problem])));
    assert(found !== undefined);
    return found;
  };
  const dismissed = (before: AccessProblem, after: AccessProblem) =>
    partition([entry(after)], [attentionKey(entry(before))]).dismissedNeeds.length === 1;
  const rejected = AppCredentialsRejected.make({
    appId: AppId.make(42),
    status: 401,
    reason: "A JSON web token could not be decoded",
  });
  const organization = GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" });
  const odoo = RepositoryName.make("Humans-Connexion/OSports_Odoo");
  const requested = AppInstallationRequested.make({
    app: personalApp,
    account: organization,
    requester: "andril-huco",
    requestedAt: DateTime.makeUnsafe("2026-12-06T16:00:00Z"),
    repositories: [odoo],
  });
  const missing = AppPermissionsMissing.make({ app: personalApp, missing: ["checks:write"] });

  // An identical check, and checks where only GitHub's message, a time, or a person differs.
  assert.isTrue(dismissed(rejected, rejected));
  assert.isTrue(
    dismissed(
      rejected,
      AppCredentialsRejected.make({
        ...rejected,
        status: 404,
        reason: "'Expiration time' claim ('exp') is too far in the future",
      }),
    ),
  );
  assert.isTrue(
    dismissed(
      requested,
      AppInstallationRequested.make({
        ...requested,
        requester: "another-member",
        requestedAt: DateTime.makeUnsafe("2026-12-07T09:00:00Z"),
      }),
    ),
  );
  assert.isTrue(
    dismissed(
      requested,
      AppInstallationRequested.make({
        ...requested,
        account: GitHubAccount.make({ login: "humans-connexion", type: "Organization" }),
      }),
    ),
  );
  // Another App, repository, or permission is another problem.
  assert.isFalse(
    dismissed(rejected, AppCredentialsRejected.make({ ...rejected, appId: AppId.make(43) })),
  );
  assert.isFalse(
    dismissed(
      requested,
      AppInstallationRequested.make({
        ...requested,
        repositories: [odoo, RepositoryName.make("Humans-Connexion/website")],
      }),
    ),
  );
  assert.isFalse(
    dismissed(
      missing,
      AppPermissionsMissing.make({ ...missing, missing: ["checks:write", "contents:write"] }),
    ),
  );
});

it("sends a GitHub access dismissal to the members of the repositories that the problem names", () => {
  const [repositoryEntry] = accessNeeds(
    Option.some(accessReport([ownedByOtherAccount(RepositoryName.make("Acme/Widgets"))])),
  );
  assert(repositoryEntry !== undefined);
  assert.deepStrictEqual(attentionAudiences(attentionKey(repositoryEntry)), [
    { _tag: "Repository", repository: RepositoryName.make("acme/widgets") },
  ]);
  const [instanceEntry] = accessNeeds(
    Option.some(
      accessReport([AppPermissionsMissing.make({ app: personalApp, missing: ["checks:write"] })]),
    ),
  );
  assert(instanceEntry !== undefined);
  assert.deepStrictEqual(attentionAudiences(attentionKey(instanceEntry)), [InstanceScope.make()]);
});

it("warns at 80 percent for either window under its pool's label and skips expired or undated windows", () => {
  const now = DateTime.makeUnsafe("2026-10-29T00:00:00Z");
  const future = DateTime.add(now, { hours: 1 });
  const window = (usedPercent: number, resetsAt: Option.Option<DateTime.Utc>) =>
    Option.some(
      RateLimitWindow.make({ usedPercent, resetsAt, windowDurationMinutes: Option.none() }),
    );
  const snapshot = PoolRateLimitsUpdated.make({
    session: ParentSession.make({
      id: AgentSessionId.make("parent"),
      agent: AgentName.make("developer"),
      brain: BrainSpec.make({
        harness: Harness.make("pi"),
        model: ModelId.make("test/model"),
        options: { effort: Effort.make("high") },
      }),
    }),
    pool: BillingPool.make("chatgptPlan"),
    rateLimits: RateLimitsSnapshot.make({
      limitId: Option.none(),
      limitName: Option.none(),
      primary: window(80, Option.some(future)),
      secondary: window(95, Option.some(future)),
    }),
  });
  const needs = poolLimitNeeds([snapshot], now, catalog.pools);
  assert.deepStrictEqual(
    needs.map(({ window, usedPercent, label }) => [window, usedPercent, label]),
    [
      ["primary", 80, "ChatGPT plan"],
      ["secondary", 95, "ChatGPT plan"],
    ],
  );
  assert(needs.every(({ login }) => Option.isNone(login)));
  const removed = PoolRateLimitsUpdated.make({
    ...snapshot,
    pool: BillingPool.make("removedPlan"),
  });
  assert.deepStrictEqual(
    poolLimitNeeds([removed], now, catalog.pools).map(({ pool, label }) => [pool, label]),
    [
      ["removedPlan", "removedPlan"],
      ["removedPlan", "removedPlan"],
    ],
    "a pool that the catalog doesn't declare shows under its ID",
  );
  for (const primary of [
    Option.none(),
    window(79.9, Option.some(future)),
    window(99, Option.none()),
    window(85, Option.some(now)),
    window(85, Option.some(DateTime.subtract(now, { seconds: 1 }))),
  ]) {
    const changed = PoolRateLimitsUpdated.make({
      ...snapshot,
      rateLimits: RateLimitsSnapshot.make({ ...snapshot.rateLimits, primary }),
    });
    assert.deepStrictEqual(
      poolLimitNeeds([changed], now, catalog.pools).map(({ window }) => window),
      ["secondary"],
    );
  }
});

it("keeps pool warnings dismissed within each threshold band and separates pools and windows", () => {
  const original = PoolLimitFact.make({
    id: "pool-limit:chatgptPlan:primary",
    pool: BillingPool.make("chatgptPlan"),
    label: "ChatGPT plan",
    login: Option.none(),
    window: "primary",
    usedPercent: 80,
    resetsAt: DateTime.makeUnsafe("2026-11-03T12:00:00Z"),
  });
  for (const [band, lastPercent] of [
    [80, 89.99],
    [90, 94.99],
    [95, 99.99],
    [100, 110],
  ] as const) {
    const need = PoolLimitFact.make({ ...original, usedPercent: band });
    const acknowledgements = [attentionKey(need)];
    const updated = PoolLimitFact.make({ ...need, usedPercent: lastPercent });
    assert.deepStrictEqual(partition([updated], acknowledgements), {
      needsYou: [],
      dismissedNeeds: [updated],
    });
    for (const changed of [
      PoolLimitFact.make({ ...need, pool: BillingPool.make("claudePlan") }),
      PoolLimitFact.make({ ...need, window: "secondary" }),
      ...[90, 95, 100]
        .filter((threshold) => threshold > band)
        .map((usedPercent) => PoolLimitFact.make({ ...need, usedPercent })),
    ]) {
      assert.deepStrictEqual(partition([changed], acknowledgements), {
        needsYou: [changed],
        dismissedNeeds: [],
      });
    }
  }
});

// Catches a dismissed budget that comes back each time that an operator changes the agent's model.
// The same for a change in the pull request's size or latest review alone.
it("keeps a budget dismissed when its loop's agent changes model or its pull request grows", () => {
  const budget = (model: string, additions: number) =>
    CycleBudgetFact.make({
      id: "cycle-budget:ask",
      ask: CycleBudgetAsk.make({
        id: CycleBudgetAskId.make("ask"),
        itemKey: ItemKey.make("github:acme/project:1"),
        repository: RepositoryName.make("acme/project"),
        loop: LoopName.make("review"),
        limit: CycleLimit.make(1),
        counts: [
          LoopCycleCount.make({
            loop: LoopName.make("review"),
            admitted: CycleCount.make(1),
            completed: CycleCount.make(1),
          }),
        ],
      }),
      itemLabel: "acme/project#1",
      itemUrl: null,
      growth: PullRequestGrowth.between(sizeOf(10, 0, "a"), sizeOf(additions, 0, "b")),
      latestReviewUrl: `https://github.com/acme/project/pull/1#pullrequestreview-${additions}`,
      brain: brainView(
        BrainSpec.make({
          harness: Harness.make("claude"),
          model: ModelId.make(model),
          options: { effort: Effort.make("high") },
        }),
      ),
    });
  const after = budget("claude-sonnet-5-6", 40);
  assert.deepStrictEqual(partition([after], [attentionKey(budget("claude-opus-5-6", 20))]), {
    needsYou: [],
    dismissedNeeds: facts(partitionNeeds([after], [], []).needsYou),
  });
});

it("shows one entry per capacity group and keeps it dismissed while the group refuses", () => {
  const group = CapacityGroup.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-4-6"),
    holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
  });
  const wait = (nextTryAt: string, runIds: ReadonlyArray<string>) =>
    CapacityWait.make({
      group,
      message: "This request would exceed your account's rate limit.",
      since: DateTime.makeUnsafe("2026-11-13T23:44:00Z"),
      refusals: 1,
      nextTryAt: DateTime.makeUnsafe(nextTryAt),
      probes: [RunId.make("probe")],
      runIds: runIds.map((id) => RunId.make(id)),
    });
  const [first] = capacityNeeds([wait("2026-11-13T23:49:00Z", ["a", "b", "c"])]);
  assert(first !== undefined);
  assert.strictEqual(first.waitingRuns, 4);
  assert.strictEqual(first.since, "2026-11-13T23:44:00.000Z");
  assert.strictEqual(first.nextTryAt, "2026-11-13T23:49:00.000Z");
  const [later] = capacityNeeds([wait("2026-11-14T00:04:00Z", ["a", "b"])]);
  assert(later !== undefined);
  assert.deepStrictEqual(partition([later], [attentionKey(first)]), {
    needsYou: [],
    dismissedNeeds: [later],
  });
});

// Catches a dismissed approval that comes back after an upgrade or a change of the loop's agent, and
// one that stays dismissed when something else asks for the approval.
it("keeps an approval dismissed when its item gets a name and its agent changes, until its decision changes", () => {
  // The revision that usine saved before approvals had `source`.
  const saved = AttentionKey.make({
    id: "approval:run",
    revision: AttentionRevision.make(
      '{"_tag":"ApprovalNeed","id":"approval:run","repository":"test/project","runId":"run","approvalDecision":{"required":true,"basis":"loop","condition":null,"error":null,"askLabel":null,"labels":[]},"loop":"triage","item":null}',
    ),
  });
  const alwaysAsks = ApprovalDecision.make({
    required: true,
    basis: "loop",
    condition: null,
    error: null,
    askLabel: null,
    labels: [],
  });
  const approval = ApprovalFact.make({
    id: saved.id,
    repository: RepositoryName.make("test/project"),
    runId: RunId.make("run"),
    approvalDecision: alwaysAsks,
    loop: LoopName.make("triage"),
    item: null,
    source: ItemRef.make({
      key: sourceItemKey(PluginName.make("sentry"), ["acme", "79"]),
      source: PluginName.make("sentry"),
      stream: StreamName.make("sentry.issue"),
      label: "CONVEX-79 Error: write conflict",
      url: Option.none(),
    }),
    brain: brainView(
      BrainSpec.make({
        harness: Harness.make("claude"),
        model: ModelId.make("claude-sonnet-5-6"),
        options: { effort: Effort.make("high") },
      }),
    ),
  });
  assert.deepStrictEqual(partition([approval], [saved]), {
    needsYou: [],
    dismissedNeeds: [approval],
  });
  assert.deepStrictEqual(attentionAudiences(attentionKey(approval)), [
    { _tag: "Repository", repository: approval.repository },
  ]);

  const asksForIdentity = ApprovalFact.make({
    ...approval,
    approvalDecision: ApprovalDecision.make({ ...alwaysAsks, basis: "identity" }),
  });
  assert.deepStrictEqual(partition([asksForIdentity], [saved]), {
    needsYou: [asksForIdentity],
    dismissedNeeds: [],
  });
});

// Catches a dismissed failure that comes back after an upgrade, or when its item gets a name.
it("keeps a failed run dismissed when its item gets a name", () => {
  const failure = RunFailureFact.make({
    id: "run-failure:run:run/1",
    repository: RepositoryName.make("test/project"),
    runId: RunId.make("run"),
    loop: LoopName.make("triage"),
    failure: AgentFailureView.make({ message: "The agent stopped." }),
  });
  // The revision that usine saved before failures had `source`.
  const saved = AttentionKey.make({
    id: failure.id,
    revision: AttentionRevision.make(
      '{"_tag":"RunFailureNeed","id":"run-failure:run:run/1","repository":"test/project","runId":"run","loop":"triage","failure":{"_tag":"AgentFailure","message":"The agent stopped."}}',
    ),
  });
  const named = RunFailureFact.make({
    ...failure,
    source: ItemRef.make({
      key: sourceItemKey(PluginName.make("sentry"), ["acme", "79"]),
      source: PluginName.make("sentry"),
      stream: StreamName.make("sentry.issue"),
      label: "CONVEX-79 Error: write conflict",
      url: Option.none(),
    }),
  });
  assert.deepStrictEqual(partition([named], [saved]), { needsYou: [], dismissedNeeds: [named] });
});
