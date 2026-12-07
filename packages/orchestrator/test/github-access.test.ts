import { assert, describe, it } from "@effect/vitest";
import { InstanceScope } from "@usine/core/access";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import type { RepositoryName } from "@usine/core/repository";
import { type AccessProblem, AccessReport, GitHubAccessInspector } from "@usine/github/diagnosis";
import { GitHubApiError } from "@usine/github/github-app";
import { Context, DateTime, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { GitHubAccess } from "../src/github-access/github-access.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { ownedByOtherAccount } from "./support/github-access.ts";
import { instance, repository } from "./support/task.ts";

type Answer = "clear" | "problem" | "failure";

const incident = ownedByOtherAccount(repository);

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
