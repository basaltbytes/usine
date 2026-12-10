import { assert, describe, expect, it } from "@effect/vitest";
import { InstancePath } from "@usine/config/file";
import { LoopFile } from "@usine/config/loop";
import { ConfigParser, formatLoop } from "@usine/config/parser";
import { loopEnvironment } from "@usine/config/payload-slices";
import type { Environment } from "@usine/core/expression";
import { ExpressionEngine, Source } from "@usine/expression/expression-engine";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { NodeFileSystem } from "@effect/platform-node";
import { issueEnvironment, pullRequestEnvironment } from "../src/plugins/bundled/github/streams.ts";
import { celWithStreams } from "./support/streams.ts";

const parserLayer = Layer.mergeAll(
  ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
  celWithStreams,
  NodeFileSystem.layer,
);

const root = new URL("../../../", import.meta.url).pathname;

/** The loop files of the repository's examples and of the config package's acceptance fixtures. */
const loopFiles = [
  "examples/essential/projects/main/loops/implement-issue.md",
  "packages/config/test/fixtures/acceptance/loops/start-dev.md",
  "packages/config/test/fixtures/acceptance/loops/review-pr.md",
  "packages/config/test/fixtures/acceptance/loops/act-on-findings.md",
  "packages/config/test/fixtures/acceptance/loops/unknown-agent.md",
];

const LoopJson = Schema.toCodecJson(LoopFile);

const appSetLabel = Source.make(`
  item.state == "OPEN" &&
  "ready-for-agent" in item.labelEvents &&
  item.labelEvents["ready-for-agent"].actor != null &&
  item.labelEvents["ready-for-agent"].actor.type == "Bot" &&
  item.labelEvents["ready-for-agent"].actor.login == "your-app-slug"
`);

describe("Bundled streams", () => {
  it.effect("decode the example and fixture loops the same with old and new stream names", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const fs = yield* FileSystem.FileSystem;
      for (const path of loopFiles) {
        const text = yield* fs.readFileString(`${root}${path}`);
        const file = InstancePath.make(`loops/${path.slice(path.lastIndexOf("/") + 1)}`);
        const earlier = text.replace(/^ {2}on: github\.(issue|pr)$/mu, "  on: $1");
        const current = text.replace(/^ {2}on: (issue|pr)$/mu, "  on: github.$1");
        expect(earlier, path).not.toBe(current);
        const loop = yield* parser.parseLoopFile(file, current);
        const old = yield* parser.parseLoopFile(file, earlier);
        expect(old, path).toEqual(loop);
        expect(["github.issue", "github.pr"], path).toContain(loop.trigger.on);

        const formatted = formatLoop(loop);
        expect(formatted, path).toContain(`  on: ${loop.trigger.on}\n`);
        expect(formatted, path).not.toMatch(/^ {2}on: (issue|pr)$/mu);
        const reparsed = yield* parser.parseLoopFile(file, formatted);
        expect(reparsed, path).toEqual(loop);

        // The stored form of the loop: an earlier version wrote the old name.
        const stored = yield* Schema.encodeEffect(LoopJson)(loop).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
        );
        expect(stored.trigger, path).toMatchObject({ on: loop.trigger.on });
        const checked = yield* parser.checkLoopDraft(
          file,
          {
            value: {
              ...stored,
              trigger: { ...Object(stored.trigger), on: loop.trigger.on.replace("github.", "") },
            },
          },
          Option.none(),
        );
        expect(checked.problems, path).toEqual([]);
        assert(Option.isSome(checked.loop));
        expect(checked.loop.value, path).toEqual(loop);
      }
    }).pipe(Effect.provide(parserLayer)),
  );

  it.effect("check each trigger against its stream's descriptor", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const parse = (trigger: string) =>
        parser
          .parseLoopFile(
            InstancePath.make("loops/develop.md"),
            `---\ntrigger:\n${trigger}agent: developer\n---\nDevelop.`,
          )
          .pipe(Effect.flip);
      const paths = (failure: { readonly details?: ReadonlyArray<{ readonly path: unknown }> }) =>
        failure.details?.map(({ path }) => path);

      const cron = yield* parse("  on: github.issue\n  if: 'true'\n  cron: '0 9 * * *'\n");
      expect(paths(cron)).toEqual([["trigger", "cron"]]);
      const backfill = yield* parse(
        "  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n  backfill: true\n",
      );
      expect(paths(backfill)).toEqual([["trigger", "backfill"]]);
      const unknown = yield* parse("  on: sentry.issue\n  if: 'true'\n");
      expect(paths(unknown)).toEqual([["trigger", "on"]]);
      expect(unknown.message).toContain("github.issue, github.pr, schedule");
    }).pipe(Effect.provide(parserLayer)),
  );

  it.effect("reads the PR base commit in conditions and prompts, including older payloads", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const engine = yield* ExpressionEngine;
      const condition = 'item.baseRefOid != null && item.baseRefOid != ""';
      const source = [
        "---",
        "trigger:",
        "  on: github.pr",
        `  if: '${condition}'`,
        "agent: reviewer",
        "---",
        "Base: {{ item.baseRefOid }}",
      ].join("\n");
      const file = InstancePath.make("loops/review-base.md");
      const loop = yield* parser.parseLoopFile(file, source);
      const cases: ReadonlyArray<readonly [Schema.JsonObject, boolean, string]> = [
        [{ baseRefOid: "a".repeat(40) }, true, "a".repeat(40)],
        [{ baseRefOid: null }, false, "null"],
        [{}, false, "null"],
      ];
      for (const [item, expectedMatch, expectedBase] of cases) {
        const context = {
          repo: { name: "basaltbytes/usine", owner: "basaltbytes", url: "https://example.test" },
          item,
        };
        const matches = yield* engine.evaluateBoolean(
          Source.make(condition),
          loopEnvironment(pullRequestEnvironment),
          context,
        );
        expect(matches).toBe(expectedMatch);
        const prompt = yield* parser.renderPrompt(loop, context);
        expect(prompt).toBe(`Base: ${expectedBase}`);
      }
      const issueFailure = yield* parser
        .parseLoopFile(file, source.replace("on: github.pr", "on: github.issue"))
        .pipe(Effect.flip);
      expect(issueFailure.stage).toBe("expression");
      expect(issueFailure.message).toContain("No such key: baseRefOid");
    }).pipe(Effect.provide(parserLayer)),
  );

  it.effect("declares the GitHub payload fields that can be null as nullable", () =>
    Effect.gen(function* () {
      const engine = yield* ExpressionEngine;
      const holds = (environment: Environment, item: Schema.JsonObject, expression: string) =>
        engine.evaluateBoolean(Source.make(expression), environment, {
          repo: { name: "basaltbytes/usine", owner: "basaltbytes", url: "https://example.test" },
          item,
        });
      const issue = {
        stateReason: null,
        closedAt: null,
        author: null,
        issueType: null,
        milestone: null,
        comments: { totalCount: 1, nodes: [{ author: null, body: "", createdAt: "" }] },
      };
      const matches = yield* holds(
        loopEnvironment(issueEnvironment),
        issue,
        "item.stateReason == null && item.closedAt == null && item.author == null && " +
          "item.issueType == null && item.milestone == null && !has(item.milestone.title) && " +
          "item.comments.nodes.all(comment, comment.author == null)",
      );
      expect(matches).toBe(true);
      const pullRequest = {
        mergedAt: null,
        author: null,
        reviewDecision: null,
        statusCheckRollup: null,
        // A team review request has no `login`; a deleted reviewer is null.
        reviewRequests: {
          totalCount: 2,
          nodes: [{ requestedReviewer: {} }, { requestedReviewer: null }],
        },
        reviews: {
          totalCount: 1,
          nodes: [{ author: null, state: "COMMENTED", body: "", submittedAt: null, commit: null }],
        },
        reviewThreads: {
          totalCount: 1,
          nodes: [
            {
              isResolved: false,
              isOutdated: false,
              path: "a.ts",
              comments: { totalCount: 1, nodes: [{ author: null, body: "" }] },
            },
          ],
        },
        comments: { totalCount: 1, nodes: [{ author: null, body: "", createdAt: "" }] },
      };
      const currentMatches = yield* holds(
        loopEnvironment(pullRequestEnvironment),
        pullRequest,
        'item.mergedAt == null && item.author == null && item.reviewDecision != "APPROVED" && ' +
          "item.statusCheckRollup == null && " +
          "item.reviewRequests.nodes.all(request, request.requestedReviewer == null || " +
          "request.requestedReviewer.login == null) && " +
          "item.reviews.nodes.all(review, review.author == null && review.submittedAt == null && " +
          "review.commit == null) && " +
          "item.reviewThreads.nodes.all(thread, thread.comments.nodes.all(comment, comment.author == null)) && " +
          "item.comments.nodes.all(comment, comment.author == null)",
      );
      expect(currentMatches).toBe(true);
    }).pipe(Effect.provide(celWithStreams)),
  );

  it.effect("rejects cron ranges with an empty bound instead of coercing it to zero", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const failure = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/bad-schedule.md"),
          [
            "---",
            "trigger:",
            "  on: schedule",
            "  if: 'true'",
            "  cron: '-1 * * * *'",
            "agent: developer",
            "---",
            "Run scheduled maintenance.",
          ].join("\n"),
        )
        .pipe(Effect.flip);

      expect(failure.stage).toBe("schema");
      expect(failure.message).toContain("valid five-field cron expression");
    }).pipe(Effect.provide(parserLayer)),
  );

  it.effect("rejects a schedule loop whose tz is not an IANA time-zone name", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const failure = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/bad-time-zone.md"),
          [
            "---",
            "trigger:",
            "  on: schedule",
            "  if: 'true'",
            "  cron: '0 9 * * *'",
            "  tz: 'Mars/Olympus_Mons'",
            "agent: developer",
            "---",
            "Run scheduled maintenance.",
          ].join("\n"),
        )
        .pipe(Effect.flip);

      expect(failure.stage).toBe("schema");
      expect(failure.message).toContain("IANA time-zone name");
    }).pipe(Effect.provide(parserLayer)),
  );

  it.effect("rejects a schedule loop with a misspelled setting instead of running it in UTC", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const failure = yield* parser
        .parseLoopFile(
          InstancePath.make("loops/paris-schedule.md"),
          [
            "---",
            "trigger:",
            "  on: schedule",
            "  if: 'true'",
            "  cron: '0 9 * * *'",
            "  timezone: Europe/Paris",
            "agent: developer",
            "---",
            "Run scheduled maintenance.",
          ].join("\n"),
        )
        .pipe(Effect.flip);

      expect(failure.stage).toBe("schema");
      expect(failure.details?.map(({ path }) => path)).toEqual([["trigger", "timezone"]]);
      expect(failure.message).toContain("Expected no excess property");
    }).pipe(Effect.provide(parserLayer)),
  );

  it.effect("selects App-set labels for approval in pr loops and checks provenance fields", () =>
    Effect.gen(function* () {
      const engine = yield* ExpressionEngine;
      const parser = yield* ConfigParser;
      const loop = yield* parser.parseLoopFile(
        InstancePath.make("loops/app-label.md"),
        `---\ntrigger:\n  on: github.pr\n  if: >-\n${appSetLabel
          .trim()
          .split("\n")
          .map((line) => `    ${line.trim()}`)
          .join("\n")}\napproval: required\nagent: developer\n---\nHandle #{{ item.number }}.`,
      );
      expect(loop.approval).toBe("required");
      for (const [actor, expected] of [
        [{ login: "your-app-slug", type: "Bot" }, true],
        [{ login: "other-app", type: "Bot" }, false],
        [{ login: "your-app-slug", type: "User" }, false],
        [null, false],
      ] as const) {
        const matches = yield* engine.evaluateBoolean(
          appSetLabel,
          loopEnvironment(pullRequestEnvironment),
          {
            item: {
              state: "OPEN",
              labelEvents: {
                "ready-for-agent": { actor, createdAt: "2026-10-28T12:00:00Z" },
              },
            },
          },
        );
        expect(matches).toBe(expected);
      }
      const currentMatches = yield* engine.evaluateBoolean(
        appSetLabel,
        loopEnvironment(pullRequestEnvironment),
        {
          item: { state: "OPEN", labelEvents: {} },
        },
      );
      expect(currentMatches).toBe(false);
      yield* engine.checkBoolean(
        Source.make(
          'timestamp(item.labelEvents["ready-for-agent"].createdAt) > timestamp("2026-01-01T00:00:00Z")',
        ),
        loopEnvironment(pullRequestEnvironment),
      );
      const badField = yield* Effect.flip(
        engine.checkBoolean(
          Source.make('item.labelEvents["ready-for-agent"].actor.typo == "Bot"'),
          loopEnvironment(pullRequestEnvironment),
        ),
      );
      expect(badField.code).toBe("type_error");
    }).pipe(Effect.provide(parserLayer)),
  );
});
