import type { AttemptSummaryView, RunSummaryView } from "@usine/api/run";
import { Option, Schema } from "effect";
import { runStateName } from "~/lib/runs/strings";

/** What a Run asked usine to do once CI passed on the head it pushed. */
interface CiWait {
  readonly pullRequest: number;
  /** The commit the Run pushed. */
  readonly head: string;
  /** The label changes usine made on each item when CI passed. */
  readonly onGreen: ReadonlyArray<{
    readonly item: number;
    readonly add: ReadonlyArray<string>;
    readonly remove: ReadonlyArray<string>;
  }>;
}

const Labels = Schema.String.pipe(Schema.Array, Schema.optionalKey);
const CiWaitJson = Schema.fromJsonString(
  Schema.Struct({
    pull_request: Schema.Finite,
    head: Schema.String,
    on_green: Schema.Struct({ item: Schema.Finite, add: Labels, remove: Labels }).pipe(
      Schema.Array,
      Schema.optionalKey,
    ),
  }),
);
const decodeCiWait = Schema.decodeUnknownOption(CiWaitJson);

/** A Run's result message, split for a list: its outcome marker, first paragraph, and the rest. */
export interface ResultParts {
  /** The outcome that the message starts with, such as `passed`, or null without a marker. */
  readonly outcome: string | null;
  /** The CI wait the message asked for, or null without one. */
  readonly ciWait: CiWait | null;
  /** The message without the markers that usine reads. */
  readonly text: string;
  /** The first paragraph of `text`. */
  readonly headline: string;
  /** `text` after its first paragraph; empty for a one-paragraph message. */
  readonly rest: string;
}

const MARKER = /^\[usine:outcome ([a-z0-9_-]+)\]\s*/mu;
/** The marker that asks usine to wait for CI, with the JSON line of what to do when it passes. */
const CI_WAIT = /^\[usine:awaiting-ci\][^\S\n]*\n?(\{.*\})?[^\S\n]*$/mu;

/**
 * Splits a result message into its outcome marker, first paragraph, and the rest. The markers that
 * usine reads, an outcome or a CI wait, are left out of the text.
 */
export const resultParts = (message: string): ResultParts => {
  const outcome = MARKER.exec(message)?.[1] ?? null;
  const text = message.replace(MARKER, "").replace(CI_WAIT, "").trim();
  const cut = text.indexOf("\n\n");
  const ciWait = Option.map(decodeCiWait(CI_WAIT.exec(message)?.[1]), (wait) => ({
    pullRequest: wait.pull_request,
    head: wait.head,
    onGreen: (wait.on_green ?? []).map(({ item, add = [], remove = [] }) => ({
      item,
      add,
      remove,
    })),
  }));
  return {
    outcome,
    ciWait: Option.getOrNull(ciWait),
    text,
    headline: cut === -1 ? text : text.slice(0, cut),
    rest: cut === -1 ? "" : text.slice(cut + 2).trim(),
  };
};

/** How a Run ended or where it is, in a word or two, with the state whose tone it takes. */
export interface Verdict {
  readonly text: string;
  /** A state that `StateMark` knows, or `outcome` for a named outcome, which has no tone. */
  readonly state: string;
  /** Whether the mark alone says it, so a list shows the text as the mark's tooltip only. */
  readonly quiet: boolean;
}

const sentence = (name: string) => {
  const words = name.replaceAll(/[-_]/gu, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

type VerdictRun = Pick<RunSummaryView, "state"> & {
  readonly attempts: ReadonlyArray<Pick<AttemptSummaryView, "outcome">>;
};

/**
 * Returns the Run's verdict: its named outcome if it succeeded with one, else its state. `outcome`
 * is the outcome read from the result message, for Run lists, where Attempts have none.
 */
export const runVerdict = (run: VerdictRun, outcome: string | null = null): Verdict => {
  const ended = run.attempts.at(-1)?.outcome;
  const named = (ended?._tag === "Succeeded" ? ended.outcome : null) ?? outcome;
  switch (run.state._tag) {
    case "Succeeded":
      return named === null
        ? { text: "Done", state: "Succeeded", quiet: true }
        : { text: sentence(named), state: "outcome", quiet: false };
    case "Waiting":
      return { text: "Waiting for approval", state: "needs-you", quiet: false };
    case "AwaitingCi":
      return { text: "Waiting for CI", state: "AwaitingCi", quiet: false };
    case "HandedOff":
      return { text: "Handed off", state: "HandedOff", quiet: false };
    case "Unknown":
      return { text: runStateName(run.state), state: "Unknown", quiet: false };
    default:
      return { text: run.state._tag, state: run.state._tag, quiet: run.state._tag === "Failed" };
  }
};
