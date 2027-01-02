import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { Harness } from "../src/agent/brain.ts";
import {
  CheckoutOrigin,
  RepositoryTrust,
  repositoryTrust,
  repositoryTrustFields,
  type RepositoryTrustMode,
  trustsRepository,
} from "../src/attempt/trust.ts";

describe("repositoryTrust", () => {
  // Catches a fork that runs its hooks with the attempt's credential by default, a repository whose
  // instructions don't load by default, and an unreadable origin that passes for a trusted one.
  it.each<[RepositoryTrustMode, CheckoutOrigin, string, string]>([
    ["members", "repository", "Trusted", "repository-branch"],
    ["members", "fork", "Locked", "fork"],
    ["members", "unknown", "Locked", "unknown"],
    ["all", "repository", "Trusted", "setting"],
    ["all", "fork", "Trusted", "setting"],
    ["all", "unknown", "Trusted", "setting"],
    ["none", "repository", "Locked", "setting"],
    ["none", "fork", "Locked", "setting"],
    ["none", "unknown", "Locked", "setting"],
  ])("with %s, a checkout from %s is %s because of %s", (mode, origin, decision, reason) => {
    const trust = repositoryTrust(mode, origin);
    assert.deepStrictEqual([trust._tag, trust.mode, trust.reason], [decision, mode, reason]);
  });
});

describe("CheckoutOrigin", () => {
  // Catches an origin that a source plugin may not answer: its whole reading of a pull request is
  // refused, and agents on the repository's own branches lose its instructions.
  it.each(["repository", "fork", "unknown"])("takes the origin %s from a source", (origin) => {
    assert.isTrue(Schema.is(CheckoutOrigin)(origin));
  });

  // Catches a misspelled origin that passes the check of a source's answer.
  it("refuses another origin", () => {
    assert.isFalse(Schema.is(CheckoutOrigin)("upstream"));
  });
});

/** The decision of an attempt whose checkout comes from `origin`, or `None` for an older attempt. */
const decisionFor = (origin: CheckoutOrigin | undefined) =>
  Option.map(Option.fromUndefinedOr(origin), (known) => repositoryTrust("members", known));

describe("trustsRepository", () => {
  // Catches a fork's pull request, or an attempt from before the decision existed, whose child
  // loads the checkout's hooks.
  it.each<{ readonly origin: CheckoutOrigin | undefined; readonly expected: boolean }>([
    { origin: "repository", expected: true },
    { origin: "fork", expected: false },
    { origin: undefined, expected: false },
  ])("is $expected for the origin $origin", ({ origin, expected }) => {
    assert.strictEqual(trustsRepository(decisionFor(origin)), expected);
  });
});

describe("repositoryTrustFields", () => {
  // Catches a log line that doesn't tell whether, or why, the repository's instructions are missing.
  it.each<{
    readonly origin: CheckoutOrigin | undefined;
    readonly fields: Readonly<Record<string, string>>;
  }>([
    {
      origin: "repository",
      fields: { repositoryTrust: "Trusted", mode: "members", reason: "repository-branch" },
    },
    { origin: "fork", fields: { repositoryTrust: "Locked", mode: "members", reason: "fork" } },
    { origin: undefined, fields: { repositoryTrust: "Locked", reason: "unknown" } },
  ])("names the decision and the reason for the origin $origin", ({ origin, fields }) => {
    assert.deepStrictEqual(repositoryTrustFields(decisionFor(origin)), fields);
  });

  // Catches a log that says an agent works without configuration that its harness loaded.
  it("names the harness that loads the configuration of a checkout that isn't trusted", () => {
    const harness = Option.some(Harness.make("other"));
    const fields = (origin: CheckoutOrigin) =>
      repositoryTrustFields(Option.some(repositoryTrust("members", origin, harness)));
    assert.deepStrictEqual(fields("fork"), {
      repositoryTrust: "Locked",
      mode: "members",
      reason: "fork",
      loadedBy: Harness.make("other"),
    });
    assert.notProperty(fields("repository"), "loadedBy");
  });
});

describe("RepositoryTrust", () => {
  // Catches a run page that fails for a run whose decision was stored before `loadedBy` existed.
  it.effect("reads a decision stored without the harness that ignores it", () =>
    Effect.gen(function* () {
      const stored = { _tag: "Locked", mode: "members", reason: "fork" };
      const trust = yield* Schema.decodeUnknownEffect(RepositoryTrust)(stored);
      assert.deepStrictEqual(trust, repositoryTrust("members", "fork"));
    }),
  );
});
