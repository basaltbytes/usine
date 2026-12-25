import { assert, it } from "@effect/vitest";
import type { Schema } from "effect";
import { DateTime, Effect, Option } from "effect";
import { CommitCheck, GitHubChecks } from "../../src/checks.ts";
import { head, json, repository, withClient } from "./support.ts";

const started = "2026-12-20T10:00:00Z";
const ended = "2026-12-20T10:05:00Z";
const run = (name: string, app: string, fields: Schema.JsonObject): Schema.JsonObject => ({
  name,
  app: { slug: app },
  status: "completed",
  conclusion: "success",
  started_at: started,
  completed_at: ended,
  html_url: `https://github.com/${repository}/runs/${name}`,
  details_url: `https://ci.example.com/${name}`,
  ...fields,
});
const checkRuns = [
  run("build", "github-actions", {}),
  run("test", "github-actions", { conclusion: "timed_out" }),
  // An App can leave out the page on GitHub and give only its own.
  run("lint", "github-actions", {
    status: "queued",
    conclusion: null,
    completed_at: null,
    html_url: "",
    details_url: "https://ci.example.com/lint",
  }),
  // The App of the test identity posts this one, so it's usine's own.
  run("usine", "usine-basaltbytes", { conclusion: "failure" }),
];
/** Answers as GitHub does: without `filter=latest`, it can also list the runs before a rerun. */
const checkRunsAt = (url: string) => {
  const latest = new URL(url).searchParams.get("filter") === "latest";
  const check_runs = latest ? checkRuns : [run("superseded", "github-actions", {}), ...checkRuns];
  return json({ total_count: check_runs.length, check_runs });
};
const statuses = [
  { context: "deploy", state: "error", target_url: "https://deploy.example.com/1" },
  { context: "preview", state: "pending", target_url: null },
].map((status) => ({ ...status, description: null, created_at: started, updated_at: ended }));

const all = Effect.gen(function* () {
  const checks = yield* GitHubChecks;
  return yield* checks.all(repository, head);
});
const time = (at: string) => Option.some(DateTime.makeUnsafe(at));
const names = (checks: ReadonlyArray<CommitCheck>) => checks.map(({ name }) => name);

it.effect("lists a commit's check runs and statuses, failures first, without usine's own", () =>
  Effect.gen(function* () {
    const checks = yield* all;
    assert.deepStrictEqual(names(checks), ["test", "deploy", "build", "lint", "preview"]);
    assert.deepStrictEqual(checks.slice(0, 2), [
      CommitCheck.make({
        name: "test",
        status: "completed",
        conclusion: Option.some("timed_out"),
        startedAt: time(started),
        completedAt: time(ended),
        url: Option.some(`https://github.com/${repository}/runs/test`),
      }),
      CommitCheck.make({
        name: "deploy",
        status: "completed",
        conclusion: Option.some("error"),
        startedAt: time(started),
        completedAt: time(ended),
        url: Option.some("https://deploy.example.com/1"),
      }),
    ]);
    assert.deepStrictEqual(checks[3]?.url, Option.some("https://ci.example.com/lint"));
    // GitHub changes a pending status's time at each update, so it isn't a completion.
    assert.deepStrictEqual(checks.slice(4), [
      CommitCheck.make({
        name: "preview",
        status: "pending",
        conclusion: Option.none(),
        startedAt: time(started),
        completedAt: Option.none(),
        url: Option.none(),
      }),
    ]);
  }).pipe(
    Effect.provide(
      withClient((url) =>
        url.includes("/check-runs?")
          ? checkRunsAt(url)
          : json({ total_count: statuses.length, statuses }),
      ),
    ),
  ),
);

it.effect("lists the check runs alone when GitHub refuses the statuses", () =>
  Effect.gen(function* () {
    const checks = yield* all;
    assert.deepStrictEqual(names(checks), ["test", "build", "lint"]);
  }).pipe(
    Effect.provide(
      withClient((url) =>
        url.includes("/check-runs?")
          ? checkRunsAt(url)
          : new Response('{"message":"Resource not accessible by integration"}', { status: 403 }),
      ),
    ),
  ),
);
