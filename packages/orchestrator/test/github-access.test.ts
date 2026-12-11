import { assert, describe, it } from "@effect/vitest";
import { InstanceScope } from "@usine/core/access";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { RepositoryName } from "@usine/core/repository";
import {
  type AccessProblem,
  AccessReport,
  AppOwnedByOtherAccount,
  GitHubAccessInspector,
} from "@usine/github/diagnosis";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import { Context, DateTime, Duration, Effect, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { accessProblemText } from "../src/github-access/explanation.ts";
import { GitHubAccess } from "../src/github-access/github-access.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { ownedByOtherAccount } from "./support/github-access.ts";
import { instance, repository } from "./support/task.ts";

/**
 * What the fake inspector answers: no problem, the incident, the incident for two repositories of
 * the organization, a 502, a rate limit until 10 minutes after the check, a defect, no problem
 * after 5 seconds, or nothing.
 */
type Answer =
  | "clear"
  | "problem"
  | "problem-of-two"
  | "failure"
  | "rate-limit"
  | "defect"
  | "slow"
  | "stuck";

const incident = ownedByOtherAccount(repository);
/** A repository of the same organization, in another project. */
const sibling = RepositoryName.make("basaltbytes/private-roadmap");

/**
 * Builds the monitor over an inspector that answers with `answer` and records the registry of
 * each inspection in `inspections`.
 */
const monitor = (answer: Ref.Ref<Answer>, inspections: Ref.Ref<ReadonlyArray<RepositoryName>>) =>
  Layer.unwrap(
    Effect.map(instance, (loaded) =>
      GitHubAccess.layer.pipe(
        Layer.provide(
          Layer.succeed(GitHubAccessInspector)({
            inspect: (registry) =>
              Effect.gen(function* () {
                yield* Ref.update(inspections, (seen) => [...seen, ...registry]);
                const checkedAt = yield* DateTime.now;
                const current = yield* Ref.get(answer);
                if (current === "failure") {
                  return yield* GitHubApiError.make({
                    operation: "list-installations",
                    status: Option.some(502),
                    message: "GitHub returned HTTP status 502",
                  });
                }
                if (current === "rate-limit") {
                  return yield* GitHubRateLimitError.make({
                    operation: "list-installations",
                    retryAt: DateTime.add(checkedAt, { minutes: 10 }),
                    message: "GitHub asked to wait",
                  });
                }
                if (current === "defect") return yield* Effect.die("the inspector broke");
                if (current === "slow") yield* Effect.sleep("5 seconds");
                if (current === "stuck") return yield* Effect.never;
                if (current === "problem-of-two") {
                  const both = AppOwnedByOtherAccount.make({
                    ...incident,
                    repositories: [repository, sibling],
                  });
                  return AccessReport.make({ checkedAt, problems: [both], covered: [] });
                }
                return AccessReport.make({
                  checkedAt,
                  problems: current === "problem" ? [incident] : [],
                  covered: current === "problem" ? [] : registry,
                });
              }),
          }),
        ),
        Layer.provide(fixedInstanceLayer(loaded)),
      ),
    ),
  ).pipe(Layer.provideMerge(changeBusLayer));

const setup = (initial: Answer) =>
  Effect.gen(function* () {
    const answer = yield* Ref.make<Answer>(initial);
    const inspections = yield* Ref.make<ReadonlyArray<RepositoryName>>([]);
    const context = yield* Layer.build(monitor(answer, inspections));
    // The first check runs at startup, without waiting.
    yield* TestClock.adjust("0 millis");
    const access = Context.get(context, GitHubAccess);
    const bus = Context.get(context, ChangeBus);
    return {
      answer,
      access,
      /** Asserts the number of checks so far; each check reads the registry of one repository. */
      expectChecks: (expected: number) =>
        Effect.map(Ref.get(inspections), (seen) => assert.strictEqual(seen.length, expected)),
      /** Asserts the problems of the latest report, or `None` before a check ends. */
      expectProblems: (expected: Option.Option<ReadonlyArray<AccessProblem>>) =>
        Effect.map(access.latest, (latest) =>
          assert.deepStrictEqual(
            Option.map(latest, ({ problems }) => problems),
            expected,
          ),
        ),
      /** Asserts the number of changes published since `revision`. */
      expectPublished: (revision: number, expected: number) =>
        Effect.map(bus.open, (journal) =>
          assert.strictEqual(journal.revision, revision + expected),
        ),
      revision: Effect.map(bus.open, ({ revision }) => revision),
      lastChanges: Effect.map(bus.open, ({ history }) => history.at(-1)?.changes),
    };
  });

describe("GitHubAccess", () => {
  it.effect("checks the registry at startup, then every 15 minutes while access is clear", () =>
    Effect.gen(function* () {
      const { access, expectChecks } = yield* setup("clear");
      yield* expectChecks(1);
      const latest = yield* access.latest;
      assert.deepStrictEqual(
        Option.map(latest, ({ covered }) => covered),
        Option.some([repository]),
      );

      yield* TestClock.adjust("14 minutes");
      yield* expectChecks(1);
      yield* TestClock.adjust("1 minute");
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("checks every 60 seconds while a problem lasts", () =>
    Effect.gen(function* () {
      const { answer, expectChecks, expectProblems } = yield* setup("problem");
      yield* expectChecks(1);
      yield* expectProblems(Option.some([incident]));

      yield* TestClock.adjust("59 seconds");
      yield* expectChecks(1);
      yield* TestClock.adjust("1 second");
      yield* expectChecks(2);

      // Fixed: the next check finds no problem and waits 15 minutes again.
      yield* Ref.set(answer, "clear");
      yield* TestClock.adjust("60 seconds");
      yield* expectChecks(3);
      yield* TestClock.adjust("14 minutes");
      yield* expectChecks(3);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the previous report after a failed check, and checks again 60 seconds later",
    () =>
      Effect.gen(function* () {
        const { access, answer, expectChecks, expectProblems } = yield* setup("problem");
        yield* Ref.set(answer, "failure");
        yield* TestClock.adjust("60 seconds");
        yield* expectChecks(2);
        yield* expectProblems(Option.some([incident]));

        const failure = yield* Effect.flip(access.check);
        assert.strictEqual(failure._tag, "GitHubApiError");

        yield* Ref.set(answer, "clear");
        yield* TestClock.adjust("60 seconds");
        yield* expectChecks(4);
        yield* expectProblems(Option.some([]));
      }).pipe(Effect.scoped),
  );

  it.effect("has no report while the first check fails", () =>
    Effect.gen(function* () {
      const { expectProblems } = yield* setup("failure");
      yield* expectProblems(Option.none());
    }).pipe(Effect.scoped),
  );

  it.effect("checks within 30 seconds of a hint, once for the hints in that time", () =>
    Effect.gen(function* () {
      const { access, expectChecks } = yield* setup("clear");
      yield* TestClock.adjust("5 minutes");
      yield* access.hint;
      yield* TestClock.adjust("10 seconds");
      yield* access.hint;
      yield* access.hint;
      yield* TestClock.adjust("19 seconds");
      yield* expectChecks(1);
      yield* TestClock.adjust("1 second");
      yield* expectChecks(2);

      // That check answered the three hints; the next one is 15 minutes later.
      yield* TestClock.adjust("14 minutes");
      yield* expectChecks(2);
      yield* TestClock.adjust("1 minute");
      yield* expectChecks(3);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores hints for 5 minutes after a check that found no problem", () =>
    Effect.gen(function* () {
      const { access, expectChecks } = yield* setup("clear");
      // A refusal that the inspection doesn't explain comes back every poll cycle.
      for (let cycle = 0; cycle < 14; cycle += 1) {
        yield* TestClock.adjust("20 seconds");
        yield* access.hint;
      }
      yield* TestClock.adjust("30 seconds");
      yield* expectChecks(1);
      // 5 minutes after the check, a hint brings the next one within 30 seconds.
      yield* access.hint;
      yield* TestClock.adjust("30 seconds");
      yield* expectChecks(2);
      // Over 15 minutes of hints every 20 seconds, 3 checks run in all.
      for (let cycle = 0; cycle < 45; cycle += 1) {
        yield* TestClock.adjust("20 seconds");
        yield* access.hint;
      }
      yield* expectChecks(4);
    }).pipe(Effect.scoped),
  );

  it.effect("backs off failed checks, ignores hints meanwhile, and counts the failures", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("failure");
      yield* expectChecks(1);
      yield* access.hint;
      yield* TestClock.adjust("59 seconds");
      yield* expectChecks(1);
      yield* TestClock.adjust("1 second");
      yield* expectChecks(2);
      yield* TestClock.adjust("119 seconds");
      yield* expectChecks(2);
      yield* TestClock.adjust("1 second");
      yield* expectChecks(3);
      const failing = yield* access.failure;
      assert.deepStrictEqual(
        Option.map(failing, ({ errorTag, failures, since }) => [
          errorTag,
          failures,
          DateTime.toEpochMillis(since),
        ]),
        Option.some(["GitHubApiError", 3, 0]),
      );
      yield* TestClock.adjust("239 seconds");
      yield* expectChecks(3);
      yield* Ref.set(answer, "clear");
      yield* TestClock.adjust("1 second");
      yield* expectChecks(4);
      const recovered = yield* access.failure;
      assert.isTrue(Option.isNone(recovered));
      // Doubling stops at 15 minutes.
      yield* Ref.set(answer, "failure");
      yield* TestClock.adjust("15 minutes");
      for (const minutes of [1, 2, 4, 8, 15]) {
        yield* TestClock.adjust(Duration.minutes(minutes));
      }
      yield* expectChecks(10);
      yield* TestClock.adjust("15 minutes");
      yield* expectChecks(11);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for GitHub's retry time after a rate limit", () =>
    Effect.gen(function* () {
      const { expectChecks } = yield* setup("rate-limit");
      yield* TestClock.adjust("9 minutes");
      yield* expectChecks(1);
      yield* TestClock.adjust("1 minute");
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("records a defect as a failed check and keeps checking", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks, expectProblems } = yield* setup("defect");
      const failing = yield* access.failure;
      assert.deepStrictEqual(
        Option.map(failing, ({ errorTag }) => errorTag),
        Option.some("Defect"),
      );
      yield* Ref.set(answer, "problem");
      yield* TestClock.adjust("60 seconds");
      yield* expectChecks(2);
      yield* expectProblems(Option.some([incident]));
    }).pipe(Effect.scoped),
  );

  it.effect("gives a check asked during a running check that check's result", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("clear");
      yield* Ref.set(answer, "slow");
      const first = yield* Effect.forkChild(access.check);
      const second = yield* Effect.forkChild(access.check);
      yield* TestClock.adjust("5 seconds");
      const [one, two] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      assert.strictEqual(one, two);
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores hints while a problem is known, and checks every 60 seconds", () =>
    Effect.gen(function* () {
      const { access, expectChecks } = yield* setup("problem");
      yield* TestClock.adjust("10 seconds");
      yield* access.hint;
      yield* TestClock.adjust("49 seconds");
      yield* expectChecks(1);
      yield* TestClock.adjust("1 second");
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("publishes one attention change when the problems change", () =>
    Effect.gen(function* () {
      const { access, answer, revision, expectPublished, lastChanges } = yield* setup("clear");
      const start = yield* revision;

      yield* access.check;
      yield* expectPublished(start, 0);

      yield* Ref.set(answer, "problem");
      yield* access.check;
      yield* expectPublished(start, 1);
      const changes = yield* lastChanges;
      assert.deepStrictEqual(changes, [
        { audience: InstanceScope.make(), target: { kind: "attention", id: "instance" } },
      ]);

      yield* access.check;
      yield* expectPublished(start, 1);

      yield* Ref.set(answer, "clear");
      yield* access.check;
      yield* expectPublished(start, 2);
    }).pipe(Effect.scoped),
  );
});

describe("GitHubAccess.explain", () => {
  const explanation = Option.some(accessProblemText(incident));

  /** Asserts what `access` explains for `name`. */
  const expectExplanation = (
    access: GitHubAccess["Service"],
    name: RepositoryName,
    expected: Option.Option<string>,
  ) => Effect.map(access.explain(name), (explained) => assert.deepStrictEqual(explained, expected));

  it.effect("answers from the last check while it ended less than 60 seconds ago", () =>
    Effect.gen(function* () {
      const { access, expectChecks } = yield* setup("problem");
      yield* TestClock.adjust("59 seconds");
      yield* expectExplanation(access, repository, explanation);
      // Names are compared without case, as GitHub does.
      yield* expectExplanation(access, RepositoryName.make("BasaltBytes/Usine"), explanation);
      yield* expectExplanation(access, RepositoryName.make("basaltbytes/other"), Option.none());
      yield* expectChecks(1);
    }).pipe(Effect.scoped),
  );

  it.effect("starts no check within 60 seconds of a check that found no problem", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("clear");
      yield* Ref.set(answer, "problem");
      yield* TestClock.adjust("59 seconds");
      yield* expectExplanation(access, repository, Option.none());
      yield* expectChecks(1);
    }).pipe(Effect.scoped),
  );

  it.effect("checks first once the last check ended 60 seconds ago or more", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("clear");
      yield* Ref.set(answer, "problem");
      yield* TestClock.adjust("60 seconds");
      yield* expectExplanation(access, repository, explanation);
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("shares one check among many explanations, and starts none soon after it", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("clear");
      yield* Ref.set(answer, "slow");
      yield* TestClock.adjust("60 seconds");
      const explanations = yield* Effect.forkChild(
        Effect.all(
          Array.from({ length: 10 }, () => access.explain(repository)),
          { concurrency: "unbounded" },
        ),
      );
      yield* TestClock.adjust("5 seconds");
      const explained = yield* Fiber.join(explanations);
      assert.deepStrictEqual(
        explained,
        Array.from({ length: 10 }, () => Option.none()),
      );
      yield* expectChecks(2);

      yield* Ref.set(answer, "problem");
      yield* TestClock.adjust("59 seconds");
      yield* expectExplanation(access, repository, Option.none());
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("answers from the latest report after a failed check, until it is 5 minutes old", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("problem");
      // Checks fail at 60, 120, and 240 seconds; the report of the first check stays.
      yield* Ref.set(answer, "failure");
      yield* TestClock.adjust("60 seconds");
      yield* expectChecks(2);
      // The check that just failed counts: the explanation starts none.
      yield* expectExplanation(access, repository, explanation);
      yield* expectChecks(2);

      yield* TestClock.adjust("241 seconds");
      yield* expectChecks(4);
      // The explanation checks, the check fails, and the report is too old to explain.
      yield* expectExplanation(access, repository, Option.none());
      yield* expectChecks(5);
    }).pipe(Effect.scoped),
  );

  it.effect("explains nothing when a check ends in a defect", () =>
    Effect.gen(function* () {
      const { access, answer, expectChecks } = yield* setup("clear");
      yield* Ref.set(answer, "defect");
      yield* TestClock.adjust("60 seconds");
      yield* expectExplanation(access, repository, Option.none());
      yield* expectChecks(2);
    }).pipe(Effect.scoped),
  );

  it.effect("waits at most 20 seconds for the check", () =>
    Effect.gen(function* () {
      const { access, answer } = yield* setup("clear");
      yield* Ref.set(answer, "stuck");
      yield* TestClock.adjust("60 seconds");
      const explained = yield* Effect.forkChild(access.explain(repository));
      yield* TestClock.adjust("19 seconds");
      assert.isUndefined(explained.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(explained);
      assert.deepStrictEqual(result, Option.none());
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the problem's other repositories out of the text", () =>
    Effect.gen(function* () {
      const { access } = yield* setup("problem-of-two");
      const explained = yield* access.explain(repository);
      assert.deepStrictEqual(explained, explanation);
      assert.isFalse(Option.exists(explained, (text) => text.includes(sibling)));
    }).pipe(Effect.scoped),
  );
});
