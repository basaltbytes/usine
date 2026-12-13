import { AttemptId } from "@usine/core/attempt";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { Schema } from "effect";
import type { RunSnapshot } from "../run-reader/model.ts";

export const CiRerunWatch = Schema.Struct({
  runId: RunId,
  attemptId: AttemptId,
  deadline: Schema.Int,
});

export type CiRerunWatch = typeof CiRerunWatch.Type;

export type CiObservation =
  | {
      readonly _tag: "AwaitingCi";
      readonly runId: RunId;
      readonly repository: RepositoryName;
      readonly snapshot: RunSnapshot;
    }
  | (CiRerunWatch & {
      readonly _tag: "RerunWatch";
      readonly repository: RepositoryName;
    });
