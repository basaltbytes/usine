import { CheckRunId, CheckRunName, CheckRunState } from "@usine/core/check-run";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { RunState } from "@usine/core/run/state";
import { type Brand, Schema } from "effect";

/** The check run that usine posted for a Run, with the state it last posted. */
export class RunCheckRun extends Schema.Class<
  RunCheckRun,
  Brand.Brand<"@usine/engine/run-checks/model/RunCheckRun">
>("@usine/engine/RunCheckRun")({
  /** The Run that the check run reports. */
  runId: RunId,
  /** The repository of the pull request. */
  repository: RepositoryName,
  /** The pull request head in the Run's trigger payload, which the check run is on. */
  head: CommitSha,
  /** The check run's name, from the Loop when the Run's Event matched. */
  name: CheckRunName,
  /** GitHub's ID of the check run. */
  checkRunId: CheckRunId,
  /** The state that usine last posted. */
  state: CheckRunState,
  /** When usine last posted the state. */
  postedAt: Schema.DateTimeUtc,
}) {}

/** A Run with the settings and trigger payload that decide its check run. */
export class RunCheckTarget extends Schema.Class<
  RunCheckTarget,
  Brand.Brand<"@usine/engine/run-checks/model/RunCheckTarget">
>("@usine/engine/RunCheckTarget")({
  runId: RunId,
  loop: LoopName,
  state: RunState,
  repository: RepositoryName,
  itemKey: ItemKey,
  /** The check run name that the Loop set when the Run's Event matched, or `None`. */
  check: Schema.Option(CheckRunName),
  /** The pull request head in the trigger payload, or `None` for a Run that no pull request started. */
  head: Schema.Option(CommitSha),
}) {}
