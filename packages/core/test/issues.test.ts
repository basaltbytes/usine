import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { AttemptId } from "../src/attempt/attempt.ts";
import { IssueNumber } from "../src/issue.ts";
import { jsonKey } from "../src/json-key.ts";
import {
  ALONE,
  type Answer,
  BOT,
  CommandFailed,
  harvest,
  NEVER_ASKED,
  ownWindow,
  singleAttemptRun,
  spec,
  VIEWER,
  window,
} from "./support/harvest.ts";

describe("issues reported by the attempt", () => {
  const created = {
    number: 7,
    title: "Unexpected timeout",
    html_url: "https://github.com/acme/demo/issues/7",
    created_at: "2026-10-19T12:01:00Z",
    user: { login: BOT },
  };
  const path = "gh api repos/acme/demo/issues/7";
  const issue = (fields: Schema.JsonObject) => Effect.succeed([jsonKey({ ...created, ...fields })]);
  const verify = (answer: Answer, report = "[usine:issue 7]") =>
    harvest([], NEVER_ASKED, [[path, answer]], spec, Effect.succeed(ALONE), report);

  it.effect("fails verification after 10 seconds when the viewer login never arrives", () =>
    Effect.gen(function* () {
      const running = yield* harvest(
        [],
        NEVER_ASKED,
        [
          [path, issue({})],
          [VIEWER, Effect.never],
        ],
        { ...spec, botLogin: Option.none() },
        Effect.succeed(ALONE),
        "[usine:issue 7]",
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isUndefined(running.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.isDefined(running.pollUnsafe());
      const result = yield* Fiber.join(running);
      assert.include(result.commands, VIEWER);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(7), check: "ReadFailed" },
      ]);
      assert.deepStrictEqual(result.facts, []);
    }),
  );

  it.effect("rejects a creation time shared with another attempt of this agent", () =>
    Effect.gen(function* () {
      const other = window(AttemptId.make("other"), "2026-10-19T12:00:30Z");
      const windows = singleAttemptRun(ownWindow, [other]);
      const result = yield* harvest(
        [],
        NEVER_ASKED,
        [[path, issue({})]],
        spec,
        Effect.succeed(windows),
        "[usine:issue 7]",
      );
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(7), check: "OutsideWindows" },
      ]);
      assert.deepInclude(result.infos, [
        "Rejected an issue created during an overlapping run",
        {
          attemptId: spec.attemptId,
          number: 7,
          at: "2026-10-19T12:01:00.000Z",
          overlappingAttemptId: other.attemptId,
        },
      ]);
      assert.deepStrictEqual(result.facts, []);
    }),
  );

  it.effect("propagates a failed attempt window read during verification", () =>
    Effect.gen(function* () {
      const error = CommandFailed.make({ message: "store offline" });
      const failure = yield* harvest(
        [],
        NEVER_ASKED,
        [[path, issue({})]],
        spec,
        Effect.fail(error),
        "[usine:issue 7]",
      ).pipe(Effect.flip);
      assert.strictEqual(failure, error);
    }),
  );

  it.effect("gives each issue its own timeout and identifies only the slow read", () =>
    Effect.gen(function* () {
      const running = yield* harvest(
        [],
        NEVER_ASKED,
        [
          [path, issue({}).pipe(Effect.delay("6 seconds"))],
          [
            "gh api repos/acme/demo/issues/8",
            issue({ number: 8, html_url: "https://github.com/acme/demo/issues/8" }).pipe(
              Effect.delay("6 seconds"),
            ),
          ],
          [
            "gh api repos/acme/demo/issues/9",
            issue({ number: 9, html_url: "https://github.com/acme/demo/issues/9" }).pipe(
              Effect.delay("11 seconds"),
            ),
          ],
        ],
        spec,
        Effect.succeed(ALONE),
        "[usine:issue 7]\n[usine:issue 8]\n[usine:issue 9]",
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("24 seconds");
      const result = yield* Fiber.join(running);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(9), check: "ReadFailed" },
      ]);
      assert.deepStrictEqual(result.facts, []);
    }),
  );

  it.effect("reads only named issues, ignoring duplicates and fenced markers", () =>
    Effect.gen(function* () {
      const report =
        "[usine:outcome done]\n[usine:issue 7]\n [usine:issue 7] \n```text\n[usine:issue 8]\n```\n~~~\n[usine:issue 9]\n~~~";
      const { facts, commands, unverifiedIssues } = yield* verify(issue({}), report);
      assert.deepStrictEqual(
        commands.filter((command) => command.startsWith("gh")),
        [path],
      );
      assert.deepStrictEqual(unverifiedIssues, []);
      const opened = facts.filter((fact) => fact._tag === "Issue");
      assert.strictEqual(opened.length, 1);
      assert.strictEqual(opened[0]?.number, 7);
      assert.strictEqual(opened[0]?.title, created.title);
    }),
  );

  for (const [check, answer, reason] of [
    ["OutsideWindows", issue({ created_at: "2026-10-18T12:01:00Z" })],
    ["OtherAuthor", issue({ user: { login: "octocat" } })],
    ["IsPullRequest", issue({ pull_request: {} })],
    ["NotFound", Effect.fail(CommandFailed.make({ message: "HTTP 404" })), "a missing issue"],
    [
      "NotFound",
      issue({ html_url: "https://github.com/acme/other/issues/7" }),
      "a transferred issue",
    ],
    ["NotFound", issue({ number: 8 }), "a different issue number"],
  ] as const)
    it.effect(`rejects ${reason ?? check}`, () =>
      Effect.gen(function* () {
        const result = yield* verify(answer);
        assert.deepStrictEqual(result.unverifiedIssues, [{ number: IssueNumber.make(7), check }]);
        assert.deepStrictEqual(result.facts, []);
      }),
    );

  it.effect("discards verified facts when another marker is malformed", () =>
    Effect.gen(function* () {
      const result = yield* verify(issue({}), "[usine:issue 7]\n[usine:issue abc]");
      assert.deepStrictEqual(result.facts, []);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { line: "[usine:issue abc]", check: "Malformed" },
      ]);
    }),
  );

  it.effect("does not retry a 404 reported on the worker's standard error", () =>
    Effect.gen(function* () {
      const missing = Effect.fail(
        CommandFailed.make({
          message: "gh exited with code 1",
          cause: new Error("gh: Not Found (HTTP 404)"),
        }),
      );
      const running = yield* verify(missing).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(running);
      assert.deepStrictEqual(
        result.commands.filter((cmd) => cmd === path),
        [path],
      );
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(7), check: "NotFound" },
      ]);
    }),
  );

  it.effect("returns ReadFailed after the issue reads exhaust their retries", () =>
    Effect.gen(function* () {
      const unavailable = Effect.fail(CommandFailed.make({ message: "HTTP 500" }));
      const running = yield* verify(unavailable).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(running);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(7), check: "ReadFailed" },
      ]);
      assert.deepStrictEqual(result.facts, []);
      assert.strictEqual(result.commands.filter((cmd) => cmd === path).length, 3);
    }),
  );
});
