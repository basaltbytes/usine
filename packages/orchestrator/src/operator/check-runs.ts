import type { LoopFile } from "@usine/config/loop";
import type { AttentionAcknowledgements } from "@usine/engine/attention";
import type { GitHubApp } from "@usine/github/github-app";
import { Effect, Option } from "effect";
import { partitionNeeds } from "./attention.ts";
import { CheckRunsWithheldNeed } from "./need.ts";
import { ReadyOverview } from "./overview/view.ts";

/**
 * Returns the overview with an entry for each Loop that names a check run while the GitHub App
 * installation withholds `checks: write`. Adds none without the App, or when its installation
 * can't be read.
 */
export const checkRunAttentionFor = (
  app: Option.Option<GitHubApp["Service"]>,
  acknowledgements: Pick<AttentionAcknowledgements["Service"], "list">,
) =>
  Effect.fn("Operator.checkRunAttention")(function* (
    overview: ReadyOverview,
    loops: ReadonlyArray<Pick<LoopFile, "name" | "check">>,
  ) {
    const checked = loops.flatMap(({ name, check }) =>
      Option.match(check, { onNone: () => [], onSome: (value) => [{ loop: name, check: value }] }),
    );
    if (checked.length === 0 || Option.isNone(app)) return overview;
    const installation = yield* app.value.installation.pipe(
      Effect.tapError((error) =>
        Effect.logWarning(
          "Added no check run attention: the GitHub App installation can't be read",
          { errorTag: error._tag, message: error.message },
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(installation)) return overview;
    if (installation.value.checks === "granted") return overview;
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
