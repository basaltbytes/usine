import type { UsineConfig } from "@usine/config/factory";
import type { OperatorLogin } from "@usine/core/operator";
import { Clock, Effect, Option } from "effect";
import { MemberAccess } from "./access.ts";
import { GitHubSignIn } from "./github.ts";
import { Member } from "./model.ts";
import { AuthStore } from "./store.ts";

export const seedOperator = Effect.fn("Authentication.seedOperator")(function* (
  login: Option.Option<OperatorLogin>,
) {
  const store = yield* AuthStore;
  if ((yield* store.members).length > 0 || Option.isNone(login)) {
    yield* Effect.logDebug(
      "Operator enrollment skipped: members exist or no operator is configured",
    );
    return;
  }
  yield* Effect.annotateCurrentSpan({ login: login.value });
  const github = yield* GitHubSignIn;
  const user = yield* github.lookup(login.value).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Operator enrollment deferred until the next start", {
        login: login.value,
        code: error.code,
      }).pipe(Effect.as(Option.none())),
    ),
  );
  if (Option.isNone(user)) return;
  yield* (yield* MemberAccess).enroll(
    Member.make({
      ...user.value,
      addedBy: user.value.login,
      addedAt: yield* Clock.currentTimeMillis,
    }),
  );
});

/**
 * Enrolls the members of a start. With the GitHub App, it removes what a personal identity added
 * before, then enrolls the configured `operator` when there are no members. With a personal
 * identity, it enrolls nobody: the runtime admits the token's account once the identity builds.
 */
export const enrollAtStart = Effect.fn("Authentication.enrollAtStart")(function* (
  config: Pick<UsineConfig, "github" | "operator">,
) {
  yield* Effect.annotateCurrentSpan({ identity: config.github.identity });
  if (config.github.identity === "personal") {
    yield* Effect.logDebug(
      "Operator enrollment skipped: the account of the personal identity is enrolled once the identity builds",
    );
    return;
  }
  yield* (yield* MemberAccess).releasePersonalIdentity;
  yield* seedOperator(config.operator);
});
