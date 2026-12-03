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

/** Returns a filter that rejects two names GitHub treats as the same label. */
export const uniqueLabelNames = <A>(nameOf: (value: A) => string) =>
  Schema.makeFilter<ReadonlyArray<A>>(
    (values) =>
      new Set(values.map((value) => canonicalLabelName(nameOf(value)))).size === values.length,
    { message: "Expected unique GitHub label names, ignoring case" },
  );

/**
 * Rejects outcome labels on a schedule loop: its runs have no issue or pull request to label, so
 * every run would fail after the agent finishes. `key` names the field in the reported path.
 */
export const scheduleWithoutOutcomeLabels = (key: string) =>
  Schema.makeFilter<{
    readonly trigger: { readonly on: string };
    readonly outcomeLabels: ReadonlyArray<string>;
  }>(
    ({ trigger, outcomeLabels }) =>
      trigger.on !== "schedule" ||
      outcomeLabels.length === 0 || {
        path: [key],
        issue: "Expected no outcome labels on a schedule loop, which has no item to label",
      },
  );

/**
 * Rejects label changes on a schedule loop, whose runs have no item to label. `key` names the
 * field in the reported path.
 */
export const scheduleWithoutLabels = (key: string) =>
  Schema.makeFilter<{
    readonly trigger: { readonly on: string };
    readonly labels: Option.Option<unknown>;
  }>(
    ({ trigger, labels }) =>
      trigger.on !== "schedule" ||
      Option.isNone(labels) || {
        path: [key],
        issue: "Expected no label changes on a schedule loop, which has no item to label",
      },
  );

type LabelChangeKeys = {
  readonly onStart: string;
  readonly onQuestion: string;
  readonly onBlocked: string;
};

interface DeclaredLabelChange {
  readonly add: ReadonlyArray<string>;
  readonly remove: ReadonlyArray<string>;
}

/**
 * Rejects a declared label change that adds and removes the same label, ignoring case. `keys`
 * names the `labels` field and its moments in the reported path.
 */
export const disjointLabelChanges = (key: string, keys: LabelChangeKeys) =>
  Schema.makeFilter<{
    readonly labels: Option.Option<{
      readonly onStart: Option.Option<DeclaredLabelChange>;
      readonly onQuestion: Option.Option<DeclaredLabelChange>;
      readonly onBlocked: Option.Option<DeclaredLabelChange>;
    }>;
  }>(({ labels }) => {
    if (Option.isNone(labels)) return true;
    for (const moment of ["onStart", "onQuestion", "onBlocked"] as const) {
      const change = labels.value[moment];
      if (Option.isNone(change)) continue;
      const added = new Set(change.value.add.map(canonicalLabelName));
      const both = change.value.remove.find((label) => added.has(canonicalLabelName(label)));
      if (both !== undefined)
        return {
          path: [key, keys[moment], "remove"],
          issue: `Expected each label in add or remove, not both; "${both}" is in both`,
        };
    }
    return true;
  });
