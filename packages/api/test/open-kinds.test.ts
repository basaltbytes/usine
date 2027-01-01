import { expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { UsineApi } from "../src/api.ts";
import { ChangeNotice, isStale, staleOn } from "../src/changes.ts";

const allowed = { allowed: true };

/** A need of a kind that a later revision of the contract adds, as the server sends it. */
const sentryNeed = {
  _tag: "SentryIssueNeed",
  id: "sentry:ABC-1",
  issue: "ABC-1",
  attention: { id: "sentry:ABC-1", revision: "40" },
  projects: ["shop"],
  notice: {
    code: "sentry.issue_spike",
    data: { issue: "ABC-1" },
    severity: "warning",
    title: "Sentry issue ABC-1 spikes",
    message: "Issue ABC-1 had 40 events in the last hour.",
    actions: [{ _tag: "Open", label: "Open in Sentry", url: "https://sentry.example.com/ABC-1" }],
  },
  can: { dismissNeed: allowed, undoDismissNeed: allowed },
};

const can = {
  approve: allowed,
  retry: allowed,
  retryWithCurrentAgent: allowed,
  editAndRetry: allowed,
  resolveFailure: allowed,
  applyCiLabels: allowed,
  pickOutcome: allowed,
  cancel: allowed,
  runAgain: allowed,
  intervene: allowed,
};

/** A run in a state, and with a harness, that a later revision adds. */
const parkedRun = {
  id: "run-1",
  itemKey: "acme/shop#7",
  loop: "shop/review",
  repository: "acme/shop",
  agent: "reviewer",
  agentBrain: {
    harness: "goose",
    model: "goose-large",
    options: [{ id: "effort", label: "Effort", value: "medium", valueLabel: "Medium" }],
  },
  state: {
    _tag: "Parked",
    label: { code: "run.state.parked", data: { until: "Monday" }, message: "Parked until Monday" },
    until: "Monday",
  },
  loopPaused: false,
  openedAt: "2026-12-11T10:00:00.000Z",
  closedAt: null,
  approval: null,
  runAgain: null,
  pullRequestUrl: null,
  can,
  attempts: [],
};

const project = {
  id: "shop",
  name: "Shop",
  repositories: ["acme/shop"],
  repository: "acme/shop",
  status: "active",
  preflightFindings: [],
  can: { createIssue: allowed, createEntity: { loop: allowed, label: allowed }, converse: allowed },
  runs: [parkedRun],
};

const navigation = {
  _tag: "Ready",
  identities: [],
  projects: [project],
  loops: [],
  webPages: "all",
};

/** A client of the contract whose server answers each path with the JSON that `answers` gives. */
const client = (answers: Schema.JsonObject) =>
  HttpApiClient.make(UsineApi, { baseUrl: "http://usine.test" }).pipe(
    Effect.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(answers[new URL(request.url).pathname] ?? null, {
                status: new URL(request.url).pathname in answers ? 200 : 404,
              }),
            ),
          ),
        ),
      ),
    ),
  );

it.effect("decodes a need of a kind that it has never seen to its common fields", () =>
  Effect.gen(function* () {
    const api = yield* client({
      "/api/views/attention": { needsYou: [sentryNeed], dismissedNeeds: [] },
    });
    const attention = yield* api.views.attention();
    expect(attention.needsYou).toMatchObject([
      {
        _tag: "Unknown",
        tag: "SentryIssueNeed",
        id: "sentry:ABC-1",
        projects: ["shop"],
        notice: { title: "Sentry issue ABC-1 spikes", severity: "warning" },
      },
    ]);
    expect(attention.needsYou[0]).not.toHaveProperty("issue");
  }),
);

it.effect("decodes a run in a state and with a harness that it has never seen", () =>
  Effect.gen(function* () {
    const api = yield* client({ "/api/views/navigation": navigation });
    const view = yield* api.views.navigation();
    const run = view.projects[0]?.runs[0];
    expect(run?.state).toMatchObject({
      _tag: "Unknown",
      tag: "Parked",
      label: { message: "Parked until Monday" },
    });
    expect(run?.agentBrain.harness).toBe("goose");
  }),
);

it.effect("decodes a change of a kind that it has never seen, which makes its reads stale", () =>
  Effect.gen(function* () {
    const notice = yield* Schema.decodeEffect(ChangeNotice)({
      revision: 9,
      reset: false,
      changes: [{ kind: "sentry-issue", id: "ABC-1" }],
    });
    const [change] = notice.changes;
    expect(change).toEqual({ kind: "Unknown", tag: "sentry-issue", id: "ABC-1" });
    if (change === undefined) return;
    expect(isStale(staleOn({ kind: "attention" }), {}, change)).toBe(true);
  }),
);

it.effect("refuses a response with a member that a closed union doesn't have", () =>
  Effect.gen(function* () {
    const api = yield* client({
      "/api/views/navigation": { ...navigation, _tag: "Migrating" },
      "/api/views/attention": {
        needsYou: [{ ...sentryNeed, notice: { ...sentryNeed.notice, severity: "fatal" } }],
        dismissedNeeds: [],
      },
    });
    const navigationError = yield* Effect.flip(api.views.navigation());
    const attentionError = yield* Effect.flip(api.views.attention());
    expect(navigationError).toBeInstanceOf(Schema.SchemaError);
    expect(attentionError).toBeInstanceOf(Schema.SchemaError);
  }),
);

it.effect("refuses a need of a known kind whose fields don't decode", () =>
  Effect.gen(function* () {
    const api = yield* client({
      "/api/views/attention": {
        needsYou: [{ ...sentryNeed, _tag: "GitHubTokenNeed" }],
        dismissedNeeds: [],
      },
    });
    const error = yield* Effect.flip(api.views.attention());
    expect(error).toBeInstanceOf(Schema.SchemaError);
  }),
);

it.effect("decodes an activity entry of a type that it has never seen to its summary", () =>
  Effect.gen(function* () {
    const fields = {
      at: "2026-12-20T10:00:00.000Z",
      category: "runs",
      failed: false,
      actor: null,
      project: "shop",
      repository: "acme/shop",
      item: null,
      run: { id: "run-1", loop: "shop/review" },
      loop: "shop/review",
    };
    const known = {
      ...fields,
      sequence: 2,
      type: "attempt.started",
      details: { number: 1, worker: "local", harness: "codex" },
      summary: "Attempt 1 of shop/review started",
    };
    const parked = {
      ...fields,
      sequence: 3,
      type: "run.parked",
      details: { until: "Monday" },
      category: "parking",
      summary: "shop/review is parked until Monday",
    };
    const api = yield* client({ "/api/activity": { entries: [parked, known], next: 2 } });
    const page = yield* api.operator.activity({ query: {} });
    expect(page.entries).toMatchObject([
      { type: "Unknown", tag: "run.parked", category: "parking", summary: parked.summary },
      { type: "attempt.started", details: { worker: "local" }, sequence: 2 },
    ]);
  }),
);
