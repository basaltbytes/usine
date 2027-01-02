import { assert, describe, it } from "@effect/vitest";
import {
  type CheckoutOrigin,
  repositoryTrust,
  type RepositoryTrustMode,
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
