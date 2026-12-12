import { CiPolicy } from "@usine/core/ci";
import { LoopName } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { PullRequest, StepResult } from "@usine/core/step/result";
import { Option } from "effect";
import { Submission } from "../src/engine/submission.ts";
import { submission } from "./support.ts";

export const head = CommitSha.make("a".repeat(40));
export const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 3600 });
export const pushed = StepResult.make({
  message: "Finished the change.",
  facts: [
    PullRequest.make({
      number: 815,
      url: new URL("https://github.com/basaltbytes/usine/pull/815"),
      base: Option.some(CommitSha.make("0".repeat(40))),
      head: Option.some(head),
    }),
  ],
});
export const required = () =>
  Submission.make({ ...submission({ number: 1 }), ciPolicy: Option.some(policy) });
