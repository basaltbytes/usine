import { WriterLogin } from "@usine/core/worker";
import { AppSlug } from "@usine/github/github-app";
import { TokenSource } from "@usine/github/identity";
import { Schema } from "effect";

/** An instance that acts on GitHub as its GitHub App. */
const AppIdentityView = Schema.Struct({
  kind: Schema.Literal("app"),
  /** The App's bot account, which usine's writes appear under. */
  login: WriterLogin,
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
