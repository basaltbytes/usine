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

/**
 * Rejects an issue or pull request loop with a CI policy that doesn't declare the label changes
 * for a passed CI, and a loop without one that declares them. A schedule loop, which can't declare
 * labels, needs none. `path` names the field in the reported path.
 */
export const ciWithGreenLabels = (path: ReadonlyArray<string>) =>
  Schema.makeFilter<{
    readonly trigger: { readonly on: string };
    readonly ci: Option.Option<unknown>;
    readonly labels: Option.Option<{ readonly onGreen: Option.Option<unknown> }>;
  }>(({ trigger, ci, labels }) => {
    const declared = Option.isSome(Option.flatMap(labels, ({ onGreen }) => onGreen));
    if (declared === (Option.isSome(ci) && trigger.on !== "schedule")) return true;
    return {
      path,
      issue: declared
        ? "Expected no on_green on a loop without a CI policy; remove it or add ci"
        : "Expected on_green on a loop with a CI policy; declare the labels to change when CI passes, or {} for none",
    };
  });

/**
 * Rejects outcomes on a loop with a CI policy that a pull request doesn't trigger. Its attempt
 * pushes a pull request that CI decides, so no outcome would apply. `path` names the field in the
 * reported path.
 */
export const ciOutcomesOnPullRequestLoops = (path: ReadonlyArray<string>) =>
  Schema.makeFilter<{
    readonly trigger: { readonly on: string };
    readonly ci: Option.Option<unknown>;
    readonly labels: Option.Option<{ readonly outcomes: Option.Option<unknown> }>;
  }>(
    ({ trigger, ci, labels }) =>
      trigger.on === "pr" ||
      Option.isNone(ci) ||
      Option.isNone(Option.flatMap(labels, ({ outcomes }) => outcomes)) || {
        path,
        issue:
          "Expected no outcomes on an issue loop with a CI policy: CI decides each run, so no outcome applies. Remove ci or labels.outcomes",
      },
  );

/**
 * Rejects a check run name on an issue or schedule loop: usine posts the check run on the head of
 * the pull request that started the run. `key` names the field in the reported path.
 */
export const checkOnPullRequestLoops = (key: string) =>
  Schema.makeFilter<{
    readonly trigger: { readonly on: string };
    readonly check: Option.Option<unknown>;
  }>(
    ({ trigger, check }) =>
      trigger.on === "pr" ||
      Option.isNone(check) || {
        path: [key],
        issue: `Expected no check on a${trigger.on === "issue" ? "n issue" : " schedule"} loop: usine posts the check run on the head of the pull request that started a run`,
      },
  );

/**
 * Rejects a pull request change in `on_green` on a pull request loop, whose item is the pull
 * request. `path` names the field in the reported path.
 */
export const pullRequestGreenLabels = (path: ReadonlyArray<string>) =>
  Schema.makeFilter<{
    readonly trigger: { readonly on: string };
    readonly labels: Option.Option<{
      readonly onGreen: Option.Option<{ readonly pullRequest: Option.Option<unknown> }>;
    }>;
  }>(
    ({ trigger, labels }) =>
      trigger.on !== "pr" ||
      Option.isNone(
        Option.flatMap(
          Option.flatMap(labels, ({ onGreen }) => onGreen),
          ({ pullRequest }) => pullRequest,
        ),
      ) || {
        path,
        issue:
          "Expected no pull_request change on a pull request loop, whose item is the pull request; move its labels to add and remove",
      },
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
