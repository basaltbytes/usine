import type { UsineConfig } from "@usine/config/factory";
import { IdentityKind } from "@usine/github/identity";
import { type Brand, Config, Effect, Option, Schema } from "effect";

/** The error when `usine up` can't act on GitHub with a personal identity. */
export class GitHubIdentityError extends Schema.TaggedError<
  GitHubIdentityError,
  Brand.Brand<"@usine/server/github-identity/GitHubIdentityError">
>("@usine/server/GitHubIdentityError")("GitHubIdentityError", {
  /** An operator-facing explanation of what to change. */
  message: Schema.NonEmptyString,
}) {}

/**
 * Returns how `usine up` acts on GitHub: `personal` when `USINE_GITHUB_IDENTITY` is `personal`,
 * otherwise as the instance's GitHub App. The variable is undocumented: it stands in for a
 * configuration setting while the personal identity can't run attempts yet.
 */
export const identityKind: Effect.Effect<IdentityKind, GitHubIdentityError> = Config.schema(
  IdentityKind,
  "USINE_GITHUB_IDENTITY",
).pipe(
  Config.withDefault("app" as const),
  Effect.mapError(() =>
    GitHubIdentityError.make({ message: "USINE_GITHUB_IDENTITY must be app or personal." }),
  ),
);

/**
 * Returns why `config` can't run with a personal identity: a worker that isn't local, which would
 * receive the operator's token, or webhook hints, which need a GitHub App.
 */
export const personalIdentityRefusal = (
  config: Pick<UsineConfig, "workers" | "webhooks">,
): Option.Option<string> => {
  const remote = config.workers.find(({ kind }) => kind !== "local");
  if (remote !== undefined)
    return Option.some(
      `USINE_GITHUB_IDENTITY=personal requires every worker to be local, because attempts get your own GitHub token. Worker ${remote.name} is ${remote.kind}.`,
    );
  if (config.webhooks.mode !== "off")
    return Option.some(
      "USINE_GITHUB_IDENTITY=personal requires webhooks.mode: off, because webhook hints need a GitHub App.",
    );
  return Option.none();
};
