import { AccessProblem } from "@usine/api/github";
import type { RepositoryName } from "@usine/core/repository";
import {
  type AccessProblemCopy,
  AccessProblem as AccessProblemRecord,
  accessProblemCopy as recordCopy,
  accessProblemKey as recordKey,
  problemRepositories as recordRepositories,
} from "@usine/github/diagnosis";
import { Schema } from "effect";

const encodeProblem = Schema.encodeSync(AccessProblem);
const decodeRecord = Schema.decodeSync(AccessProblemRecord);

/**
 * Returns `problem` as the record of `@usine/github`, whose copy the web still uses. Both schemas
 * have the same JSON form.
 */
const accessProblemRecord = (problem: AccessProblem): AccessProblemRecord =>
  decodeRecord(encodeProblem(problem));

/** Returns the title, detail, and fix of `problem`. */
export const accessProblemCopy = (problem: AccessProblem): AccessProblemCopy =>
  recordCopy(accessProblemRecord(problem));

/** Returns a stable key for `problem` and its subject. */
export const accessProblemKey = (problem: AccessProblem): string =>
  recordKey(accessProblemRecord(problem));

/** Returns the registry repositories that `problem` names; empty when it affects every one. */
export const problemRepositories = (problem: AccessProblem): ReadonlyArray<RepositoryName> =>
  recordRepositories(accessProblemRecord(problem));
