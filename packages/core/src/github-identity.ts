import { Schema } from "effect";

/**
 * How an instance acts on GitHub: `app` as its GitHub App, or `personal` as the operator's own
 * GitHub account.
 */
export const GitHubIdentityKind = Schema.Literals(["app", "personal"]);
export type GitHubIdentityKind = typeof GitHubIdentityKind.Type;
