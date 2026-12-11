import { jsonKey } from "@usine/core/json-key";
import type { PluginName, SourceFailure, SourceFailureCause } from "@usine/core/plugin";
import { Match, Option } from "effect";
import type { RefusalFacts } from "../github-access/github-access.ts";
import type { PluginSourceFailure } from "../plugins/source/failures.ts";
import { refusalsExplainedBy } from "./github-access/projection.ts";
import type { NeedView } from "@usine/api/needs";
import { ReadyOverview } from "@usine/api/overview";
import { type NeedFact, SourceFailureFact } from "./needs/fact.ts";

/** Returns one entry per failure of `failures`, in their order, with the ID `source-failure:<plugin>:<key>`. */
export const sourceFailureNeeds = (
  failures: ReadonlyArray<PluginSourceFailure>,
): ReadonlyArray<SourceFailureFact> =>
  failures.map(({ plugin, failure }) =>
    SourceFailureFact.make({
      id: `source-failure:${plugin}:${failure.key}`,
      source: plugin,
      failure,
    }),
  );

const listedKey = (source: PluginName, key: string) => jsonKey([source, key]);

const refusalFacts = ({
  errorTag,
  status,
}: Extract<SourceFailureCause, { readonly _tag: "Refusal" }>): RefusalFacts =>
  Option.match(status, {
    onNone: () => ({ errorTag }),
    onSome: (code) => ({ errorTag, status: code }),
  });

/**
 * Returns whether an entry among `needs` explains a need: a source failure whose `Failure` cause
 * names another failure of the same plugin among `needs`, or whose `Refusal` cause a GitHub access
 * or GitHub token entry among `needs` explains. A cause that `needs` doesn't hold explains nothing,
 * and neither does a `Failure` cause that leads back to the need, so every failure on a cycle of
 * causes stays shown.
 */
const explainedBy = (
  needs: ReadonlyArray<NeedFact | NeedView>,
): ((need: NeedFact | NeedView) => boolean) => {
  const failures = new Map(
    needs.flatMap((need) =>
      need._tag === "SourceFailureNeed"
        ? [[listedKey(need.source, need.failure.key), need.failure] as const]
        : [],
    ),
  );
  /** The listed failure of `source` that `failure`'s `Failure` cause names, if any. */
  const causeOf = (source: PluginName, failure: SourceFailure) =>
    Option.flatMap(failure.cause, (cause) =>
      cause._tag === "Failure" && failures.has(listedKey(source, cause.key))
        ? Option.some(listedKey(source, cause.key))
        : Option.none(),
    );
  /** Whether following `Failure` causes from `start` comes back to `start`. */
  const onCycle = (source: PluginName, start: string) => {
    const visited = new Set<string>();
    let next = Option.some(start);
    while (Option.isSome(next) && !visited.has(next.value)) {
      visited.add(next.value);
      const failure = failures.get(next.value);
      next = failure === undefined ? Option.none() : causeOf(source, failure);
      if (Option.contains(next, start)) return true;
    }
    return false;
  };
  const refusals = refusalsExplainedBy(needs);
  return (need) =>
    need._tag === "SourceFailureNeed" &&
    Option.exists(need.failure.cause, (cause) =>
      Match.valueTags(cause, {
        Failure: () =>
          Option.isSome(causeOf(need.source, need.failure)) &&
          !onCycle(need.source, listedKey(need.source, need.failure.key)),
        Refusal: (refusal) =>
          Option.exists(refusals, (explains) =>
            explains(refusalFacts(refusal), need.failure.repository),
          ),
      }),
    );
};

/**
 * Leaves out of `view` the source failures that an entry of `view` explains, shown or dismissed,
 * and returns `view` itself when it has none. Run it on a member's view, so that a member who
 * can't see the explaining entry still sees the failures.
 */
export const withoutExplainedFailures = (view: ReadyOverview): ReadyOverview => {
  const explained = explainedBy([...view.needsYou, ...view.dismissedNeeds]);
  const needsYou = view.needsYou.filter((need) => !explained(need));
  const dismissedNeeds = view.dismissedNeeds.filter((need) => !explained(need));
  return needsYou.length === view.needsYou.length &&
    dismissedNeeds.length === view.dismissedNeeds.length
    ? view
    : ReadyOverview.make({ ...view, needsYou, dismissedNeeds });
};

/** Counts the needs among `needs` that another entry among them explains. */
export const explainedFailures = (needs: ReadonlyArray<NeedFact | NeedView>): number =>
  needs.filter(explainedBy(needs)).length;
