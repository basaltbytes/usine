import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { canonicalLabelName } from "@usine/core/label";
import { Option, Schema } from "effect";

export const nonBlankString = (message: string) =>
  Schema.String.check(Schema.isPattern(/\S/u, { message }));

/** Returns a filter that rejects two names GitHub treats as the same repository. */
export const uniqueRepositoryNames = <A>(nameOf: (value: A) => RepositoryName) =>
  Schema.makeFilter<ReadonlyArray<A>>(
    (values) =>
      new Set(values.map((value) => canonicalRepositoryName(nameOf(value)))).size === values.length,
    { message: "Expected unique repository names, ignoring case" },
  );

type LabelChangeKeys = {
  readonly onStart: string;
  readonly onQuestion: string;
  readonly onBlocked: string;
  readonly onGreen: string;
  /** The pull request change inside `onGreen`. */
  readonly pullRequest: string;
  readonly outcomes: string;
};

interface DeclaredLabelChange {
  readonly add: ReadonlyArray<string>;
  readonly remove: ReadonlyArray<string>;
}

/** Returns a label that `change` both adds and removes, ignoring case. */
const addedAndRemoved = (change: DeclaredLabelChange): string | undefined => {
  const added = new Set(change.add.map(canonicalLabelName));
  return change.remove.find((label) => added.has(canonicalLabelName(label)));
};

const bothIssue = (label: string) =>
  `Expected each label in add or remove, not both; "${label}" is in both`;

/**
 * Rejects a declared label change or outcome that adds and removes the same label, ignoring case.
 * `keys` names the `labels` field, its moments, and its outcomes in the reported path.
 */
export const disjointLabelChanges = (key: string, keys: LabelChangeKeys) =>
  Schema.makeFilter<{
    readonly labels: Option.Option<{
      readonly onStart: Option.Option<DeclaredLabelChange>;
      readonly onQuestion: Option.Option<DeclaredLabelChange>;
      readonly onBlocked: Option.Option<DeclaredLabelChange>;
      readonly onGreen: Option.Option<
        DeclaredLabelChange & { readonly pullRequest: Option.Option<DeclaredLabelChange> }
      >;
      readonly outcomes: Option.Option<{ readonly [name: string]: DeclaredLabelChange }>;
    }>;
  }>(({ labels }) => {
    if (Option.isNone(labels)) return true;
    for (const moment of ["onStart", "onQuestion", "onBlocked"] as const) {
      const change = labels.value[moment];
      if (Option.isNone(change)) continue;
      const both = addedAndRemoved(change.value);
      if (both !== undefined)
        return { path: [key, keys[moment], "remove"], issue: bothIssue(both) };
    }
    if (Option.isSome(labels.value.onGreen)) {
      const green = labels.value.onGreen.value;
      const both = addedAndRemoved(green);
      if (both !== undefined)
        return { path: [key, keys.onGreen, "remove"], issue: bothIssue(both) };
      const pullRequest = Option.map(green.pullRequest, addedAndRemoved);
      if (Option.isSome(pullRequest) && pullRequest.value !== undefined)
        return {
          path: [key, keys.onGreen, keys.pullRequest, "remove"],
          issue: bothIssue(pullRequest.value),
        };
    }
    const outcomes = Option.getOrElse(labels.value.outcomes, () => ({}));
    for (const [name, outcome] of Object.entries(outcomes)) {
      const both = addedAndRemoved(outcome);
      if (both !== undefined)
        return { path: [key, keys.outcomes, name, "remove"], issue: bothIssue(both) };
    }
    return true;
  });
