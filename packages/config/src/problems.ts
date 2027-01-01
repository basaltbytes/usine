import { type Array as Arr, Option, Predicate } from "effect";
import { ConfigFileError, type ConfigProblem, type InstancePath } from "./file.ts";

export type Problem = typeof ConfigProblem.Type;

/** Writes `path` as a schema issue's path is written, such as `["trigger"]["if"]`. */
const formatPath = (path: Problem["path"]): string =>
  path.map((segment) => (Predicate.isNumber(segment) ? `[${segment}]` : `["${segment}"]`)).join("");

/** Returns a schema-stage failure of `file` with `problems`, formatted as a schema issue is. */
export const problemsError = (file: InstancePath, problems: Arr.NonEmptyReadonlyArray<Problem>) =>
  ConfigFileError.make({
    file,
    stage: "schema",
    expression: Option.none(),
    message: problems.map(({ path, message }) => `${message}\n  at ${formatPath(path)}`).join("\n"),
    details: problems,
  });
