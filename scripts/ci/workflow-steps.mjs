import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";

const directory = new URL("../../.github/workflows/", import.meta.url);

/** The text of every workflow, by file name. */
export const workflowTexts = new Map(
  readdirSync(directory)
    .filter((file) => /\.ya?ml$/u.test(file))
    .map((file) => [file, readFileSync(new URL(file, directory), "utf8")]),
);

/** The steps of every workflow, each with its workflow file and job name. */
export const workflowSteps = [...workflowTexts].flatMap(([file, text]) =>
  Object.entries(parse(text).jobs).flatMap(([job, { steps = [] }]) =>
    steps.map((step) => ({ file, job, step })),
  ),
);
