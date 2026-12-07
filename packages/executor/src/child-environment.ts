import type { WriterAccount } from "@usine/core/worker";
import type { Option } from "effect";
import { withGitHooks } from "./pre-push-hook.ts";

/**
 * Returns the variables that make `author` the author and committer of every commit git makes
 * with them. They take precedence over `user.name` and `user.email` in every git config,
 * including the Worker user's global one.
 */
export const commitIdentity = (author: WriterAccount) =>
  ({
    GIT_AUTHOR_NAME: author.login,
    GIT_AUTHOR_EMAIL: author.noreplyEmail,
    GIT_COMMITTER_NAME: author.login,
    GIT_COMMITTER_EMAIL: author.noreplyEmail,
  }) satisfies Record<string, string>;

/**
 * The only variables of this process that a command or harness session on this host receives
 * (ADR 0011).
 */
export const HOST_ENVIRONMENT_ALLOWLIST = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "LANG",
  "LC_ALL",
  "PATH",
  "SHELL",
  "TMPDIR",
  "USER",
] as const;

/** Disables Claude account connectors and nonessential traffic in a harness session. */
export const harnessDefaults = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
} satisfies Record<string, string>;

/**
 * Returns the environment for an attempt's parent and children on every worker kind.
 * Adds `harnessDefaults` and `commitIdentity(author)`, and `gitHooks` as `core.hooksPath` if set.
 */
export const childEnvironment = (
  environment: Readonly<Record<string, string>>,
  author: WriterAccount,
  gitHooks: Option.Option<string>,
): Record<string, string> =>
  withGitHooks(
    {
      ...environment,
      ...commitIdentity(author),
      ...harnessDefaults,
    },
    gitHooks,
  );
