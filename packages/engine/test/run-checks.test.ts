import { assert, describe, it } from "@effect/vitest";
import { CheckRunId, CheckRunName } from "@usine/core/check-run";
import { Event } from "@usine/core/event";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { DateTime, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

import { Submission } from "../src/engine/submission.ts";
import { RunCheckRun, RunCheckRuns } from "../src/run-checks/run-checks.ts";
import { RunStore } from "../src/store/store.ts";
import { lifecycleSubmission, withRunStore } from "./store/support.ts";

const head = CommitSha.make("a".repeat(40));
const check = CheckRunName.make("usine/walkthrough");

describe("run check runs", () => {
  it.live("reads the check name and starting head that the trigger Event recorded", () =>
    withRunStore(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const checks = yield* RunCheckRuns;
        const sql = yield* SqlClient.SqlClient;
        const runId = RunId.make("run-check");
        const submitted = Submission.make({
          ...lifecycleSubmission,
          event: Event.make({ ...lifecycleSubmission.event, payload: { headRefOid: head } }),
          check: Option.some(check),
        });
        yield* store.recordAndClaim(submitted, runId);

        assert.deepStrictEqual((yield* store.submission(runId)).check, Option.some(check));
        assert.deepStrictEqual((yield* store.snapshot(runId)).check, Option.some(check));
        const target = yield* checks.target(runId);
        assert.deepStrictEqual(
          Option.map(target, ({ check, head, loop }) => ({ check, head, loop })),
          Option.some({
            check: Option.some(check),
            head: Option.some(head),
            loop: lifecycleSubmission.loop,
          }),
        );
        const open = yield* checks.unsettled;
        assert.deepStrictEqual(open, [runId]);
        const missing = yield* checks.target(RunId.make("missing"));
        assert.deepStrictEqual(missing, Option.none());

        // Versions before checks were stored left the column null.
        yield* sql`UPDATE usine_trigger_events SET check_name = NULL WHERE event_id = ${submitted.event.id}`;
        assert.deepStrictEqual((yield* store.submission(runId)).check, Option.none());
        const withoutCheck = yield* checks.unsettled;
        assert.deepStrictEqual(withoutCheck, []);
      }).pipe(Effect.provide(RunCheckRuns.layer)),
    ),
  );

  it.live("replaces a Run's check run record and lists it while its state is in progress", () =>
    withRunStore(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const checks = yield* RunCheckRuns;
        const runId = RunId.make("run-check-record");
        yield* store.recordAndClaim(
          Submission.make({ ...lifecycleSubmission, check: Option.some(check) }),
          runId,
        );
        yield* store.cancel(runId);
        const closed = yield* checks.unsettled;
        assert.deepStrictEqual(closed, []);
        const unposted = yield* checks.get(runId);
        assert.deepStrictEqual(unposted, Option.none());

        const posted = RunCheckRun.make({
          runId,
          repository: lifecycleSubmission.repository,
          head,
          name: check,
          checkRunId: CheckRunId.make(42),
          state: "in_progress",
          postedAt: DateTime.makeUnsafe("2026-12-05T00:00:00Z"),
        });
        yield* checks.save(posted);
        const recorded = yield* checks.get(runId);
        assert.deepStrictEqual(recorded, Option.some(posted));
        const inProgress = yield* checks.unsettled;
        assert.deepStrictEqual(inProgress, [runId]);

        const cancelled = RunCheckRun.make({ ...posted, state: "cancelled" });
        yield* checks.save(cancelled);
        const replaced = yield* checks.get(runId);
        assert.deepStrictEqual(replaced, Option.some(cancelled));
        const settled = yield* checks.unsettled;
        assert.deepStrictEqual(settled, []);
      }).pipe(Effect.provide(RunCheckRuns.layer)),
    ),
  );
});
