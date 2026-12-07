import { WriterLogin } from "@usine/core/worker";
import { AppSlug } from "@usine/github/github-app";
import { type GitHubIdentity, TokenSource } from "@usine/github/identity";
import { Effect, Schema } from "effect";

/** An instance that acts on GitHub as its GitHub App. */
const AppIdentityView = Schema.Struct({
  kind: Schema.Literal("app"),
  /** The App's bot account, which usine's writes appear under. */
  login: WriterLogin,
  /** The App's slug. */
  app: AppSlug,
});

/** An instance that acts on GitHub as the operator's own account. */
const PersonalIdentityView = Schema.Struct({
  kind: Schema.Literal("personal"),
  /** The operator's GitHub login, which usine's writes appear under. */
  login: WriterLogin,
  /** Where usine reads the operator's token: `gh`, or `environment` for `USINE_GITHUB_TOKEN`. */
  source: TokenSource,
});

/** How the instance acts on GitHub. It never carries a token. */
export const GitHubIdentityView = Schema.Union([AppIdentityView, PersonalIdentityView]).annotate({
  title: "GitHubIdentityView",
  description:
    "How the instance acts on GitHub: as its GitHub App, or as a personal identity, the operator's own account. It never carries a token.",
});
export type GitHubIdentityView = typeof GitHubIdentityView.Type;

/** Reads how `identity` acts on GitHub: the account that usine's writes appear under. */
export const gitHubIdentityView = Effect.fn("Operator.gitHubIdentity")(function* (
  identity: GitHubIdentity["Service"],
) {
  const writer = yield* identity.writer;
  yield* Effect.annotateCurrentSpan({ kind: identity.kind, login: writer.account.login });
  const view: GitHubIdentityView =
    writer._tag === "AppWriter"
      ? { kind: "app", login: writer.account.login, app: writer.slug }
      : { kind: "personal", login: writer.account.login, source: writer.source };
  return view;
});
