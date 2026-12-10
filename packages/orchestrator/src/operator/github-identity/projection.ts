import type { GitHubIdentity } from "@usine/github/identity";
import { Effect } from "effect";
import { GitHubIdentityView } from "@usine/api/github";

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
