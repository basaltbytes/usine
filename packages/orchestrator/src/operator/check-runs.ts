import type { LoopFile } from "@usine/config/loop";
import type { AttentionAcknowledgements } from "@usine/engine/attention";
import type { GitHubIdentity } from "@usine/github/identity";
import { Effect, Option } from "effect";
import { partitionNeeds } from "./attention.ts";
import { CheckRunsWithheldNeed } from "./need.ts";
import { ReadyOverview } from "./overview/view.ts";

/**
 * Returns the overview with an entry for each Loop that names a check run while the GitHub App
 * installation withholds `checks: write`. Adds none without a GitHub identity, with a personal
 * identity, or when the installation can't be read.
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
      Effect.tapError((error) =>
        Effect.logWarning(
          "Added no check run attention: the GitHub App installation can't be read",
          { errorTag: error._tag, message: error.message },
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(access)) return overview;
    if (access.value.post !== "withheld") return overview;
    yield* Effect.logDebug("The installation withholds checks: write; loops name a check run", {
      loops: checked.map(({ loop }) => loop),
    });
    const needs = checked.map(({ loop, check }) =>
      CheckRunsWithheldNeed.make({ id: `check-runs-withheld:${loop}`, loop, check }),
    );
    const storedAcknowledgements = yield* acknowledgements.list;
    const { needsYou, dismissedNeeds } = partitionNeeds(needs, storedAcknowledgements);
    return ReadyOverview.make({
      ...overview,
      needsYou: [...overview.needsYou, ...needsYou],
      dismissedNeeds: [...overview.dismissedNeeds, ...dismissedNeeds],
    });
  });
