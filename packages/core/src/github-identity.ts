import { Schema } from "effect";

/**
 * How an instance acts on GitHub: `app` as its GitHub App, or `personal` as the operator's own
 * GitHub account.
 */
export const GitHubIdentityKind = Schema.Literals(["app", "personal"]);
export type GitHubIdentityKind = typeof GitHubIdentityKind.Type;

/** The docs guide that explains how to fix each GitHub access problem, with a section per fix. */
export const FIX_GITHUB_ACCESS_GUIDE = "https://docs.usine.dev/guides/fix-github-access/";
