import type { LoopFile } from "@usine/config/loop";
import type { AttentionAcknowledgements } from "@usine/engine/attention";
import type { GitHubIdentity } from "@usine/github/identity";
import { Effect, Option } from "effect";
import { partitionNeeds } from "./attention.ts";
import { CheckRunsWithheldFact } from "./needs/fact.ts";
import { ReadyOverview } from "@usine/api/overview";

/**
 * Returns the overview with an entry for each Loop that names a check run that usine can't post:
 * the GitHub App installation withholds `checks: write`, or usine acts as a personal identity, and
 * GitHub lets only Apps create check runs. Adds none without a GitHub identity, or when the
 * installation or the account can't be read.
 */
export const checkRunAttentionFor = (
  identity: Option.Option<GitHubIdentity["Service"]>,
  acknowledgements: Pick<AttentionAcknowledgements["Service"], "list">,
) =>
  Effect.fn("Operator.checkRunAttention")(function* (
    overview: ReadyOverview,
    loops: ReadonlyArray<Pick<LoopFile, "name" | "check">>,
  ) {
    const checked = loops.flatMap(({ name, check }) =>
      Option.match(check, { onNone: () => [], onSome: (value) => [{ loop: name, check: value }] }),
    );
    if (checked.length === 0 || Option.isNone(identity)) return overview;
    const access = yield* identity.value.checkRuns.pipe(
      Effect.flatMap(({ post }) =>
        post === "granted"
          ? Effect.succeedNone
          : Effect.map(identity.value.writer, ({ account }) =>
              Option.some({
                reason:
                  post === "withheld" ? ("withheld" as const) : ("personal-identity" as const),
                login: account.login,
              }),
            ),
      ),
      Effect.tapError((error) =>
        Effect.logWarning(
          "Added no check run attention: the GitHub App installation or the account can't be read",
          { errorTag: error._tag, message: error.message },
        ),
      ),
      Effect.orElseSucceed(Option.none),
    );
    if (Option.isNone(access)) return overview;
    const { reason, login } = access.value;
    yield* Effect.logDebug("usine can't post check runs; loops name a check run", {
      reason,
      login,
      loops: checked.map(({ loop }) => loop),
    });
    const needs = checked.map(({ loop, check }) =>
      CheckRunsWithheldFact.make({ id: `check-runs-withheld:${loop}`, loop, check, reason, login }),
    );
    const storedAcknowledgements = yield* acknowledgements.list;
    const { needsYou, dismissedNeeds } = partitionNeeds(
      needs,
      storedAcknowledgements,
      overview.projects,
    );
    return ReadyOverview.make({
      ...overview,
      needsYou: [...overview.needsYou, ...needsYou],
      dismissedNeeds: [...overview.dismissedNeeds, ...dismissedNeeds],
    });
  });
