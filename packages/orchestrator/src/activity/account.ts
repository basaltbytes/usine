import type { ActivityActor } from "@usine/core/activity";
import type { GitHubWriter } from "@usine/github/identity";

/** An account as GitHub names it in a label's history. */
export interface GitHubAccount {
  readonly login: string;
  readonly type: string;
}

/** Returns the actor of an event for which GitHub gives only a login. */
export const gitHubActor = (login: string): ActivityActor => ({ kind: "github", name: login });

/** Returns how GitHub names `writer`: an App by its slug, without the `[bot]` of its login. */
export const accountOf = (writer: GitHubWriter) =>
  writer._tag === "AppWriter"
    ? ({ type: "Bot", login: writer.slug } as const)
    : ({ type: "User", login: writer.account.login } as const);

/** Whether both are the same account. A bot can have the login of a user, so the type counts. */
export const isSameAccount = (left: GitHubAccount, right: GitHubAccount) =>
  left.type === right.type && left.login.toLowerCase() === right.login.toLowerCase();
