import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const directory = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));

export const workflowFiles = () => readdirSync(directory).filter((file) => /\.ya?ml$/u.test(file));

export const readWorkflow = (file) => readFileSync(join(directory, file), "utf8");

/** The steps of the given workflow files, each with its file and job name. */
export const workflowSteps = (files) =>
  files.flatMap((file) =>
    Object.entries(parse(readWorkflow(file)).jobs).flatMap(([job, { steps = [] }]) =>
      steps.map((step) => ({ file, job, step })),
    ),
  );
