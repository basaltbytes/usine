import { TranscriptEventView } from "@usine/api/transcript";
import { Harness } from "@usine/core/agent/brain";
import { TranscriptSequence } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { SalvagePushed, SalvageRef } from "@usine/core/attempt/salvage";
import { type RepositoryTrust, repositoryTrust } from "@usine/core/attempt/trust";
import { CommitSha } from "@usine/core/repository";
import { Option } from "effect";
import { assert, describe, it } from "vitest";
import { readerDocument } from "~/lib/runs/transcript/document/model";
import { attemptId, liveAttempt } from "~/lib/runs/transcript/fixture";
import { projectTranscript } from "~/lib/runs/transcript/model";

describe("the start of an attempt", () => {
  const conflictingSalvage = Option.some(
    SalvagePushed.make({
      ref: SalvageRef.make("usine/salvage/run/1"),
      commit: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
    }),
  );
  const conflict =
    "Not applied: the previous attempt's work on usine/salvage/run/1 at 0123456 conflicts with the current revision. It is still on usine/salvage/run/1";
  const fork = repositoryTrust("members", "fork");
  const ignored = (mode: "members" | "none") =>
    Option.some(repositoryTrust(mode, "fork", Option.some(Harness.make("antigravity"))));
  const loadedAnyway =
    "Repository configuration loaded without trust: Antigravity has no setting to turn it off";

  // Catches an attempt that works without the repository's instructions and doesn't say so, one that
  // says so although its harness loaded them, and a line in the normal case.
  it.each<
    readonly [
      string,
      Partial<Pick<AttemptChannel.Started, "conflictingSalvage" | "repositoryTrust">>,
      ReadonlyArray<string>,
    ]
  >([
    [
      "a fork",
      { repositoryTrust: Option.some(fork) },
      ["Repository configuration not loaded: pull request from a fork"],
    ],
    [
      "the mode none",
      { repositoryTrust: Option.some(repositoryTrust("none", "repository")) },
      ["Repository configuration not loaded: repository_trust is none"],
    ],
    [
      "an unknown origin",
      { repositoryTrust: Option.some(repositoryTrust("members", "unknown")) },
      ["Repository configuration not loaded: origin of the pull request is unknown"],
    ],
    ["a harness that ignores a fork", { repositoryTrust: ignored("members") }, [loadedAnyway]],
    ["a harness that ignores the mode none", { repositoryTrust: ignored("none") }, [loadedAnyway]],
    [
      "a trusted checkout",
      { repositoryTrust: Option.some(repositoryTrust("members", "repository")) },
      [],
    ],
    ["an older attempt", { repositoryTrust: Option.none<RepositoryTrust>() }, []],
    [
      "a fork after conflicting work",
      { conflictingSalvage, repositoryTrust: Option.some(fork) },
      [conflict, "Repository configuration not loaded: pull request from a fork"],
    ],
  ])("shows what %s loads", (_name, started, expected) => {
    const events = [
      TranscriptEventView.make({
        sequence: TranscriptSequence.make(1),
        attemptId,
        receivedAt: liveAttempt.startedAt,
        direction: "outbound",
        payload: AttemptChannel.Started.make(started),
      }),
    ];
    const attempts = [liveAttempt];
    const label = (harness: Harness) => (harness === "antigravity" ? "Antigravity" : harness);
    const rows =
      readerDocument(
        projectTranscript(events, attempts, [], new Set(), label),
        attempts,
        events,
        label,
      ).chapters[0]?.rows ?? [];
    assert.deepStrictEqual(
      rows.map((row) => (row._tag === "Note" ? row.text : row._tag)),
      expected,
    );
    assert.lengthOf(new Set(rows.map(({ key }) => key)), expected.length);
  });
});
