import { ComputerId, ComputerName } from "@usine/core/computer";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { StaleOn, staleOn } from "../changes.ts";
import { ComputerNotConnected, ComputerNotFound, StoreFailed } from "../errors/errors.ts";
import { OperatorHttpPolicy } from "../operator/policy.ts";
import { AgentView, AvailabilityView } from "./agents.ts";

/** One of the calling member's computers, whose harness can run their supervisor turns. */
export const ComputerView = Schema.Struct({
  id: ComputerId,
  name: ComputerName,
  /** Whether the computer's link to the instance is open. */
  connected: Schema.Boolean,
  /** When the link was last known to be open. */
  lastSeen: Schema.DateTimeUtc,
  /** Whether a turn can run on the computer now, and why not. */
  ...AvailabilityView.fields,
  /** What the computer last reported about Claude Code and Codex. */
  harnesses: Schema.Array(AgentView),
}).annotate({ title: "Computer" });

export const ComputersView = Schema.Struct({
  computers: Schema.Array(ComputerView),
}).annotate({ title: "Computers" });

export const RenameComputerPayload = Schema.Struct({ name: ComputerName }).annotate({
  title: "Rename computer",
});

/** A refused or failed request about the member's computers. */
const computerErrors = [ComputerNotFound, ComputerNotConnected, StoreFailed] as const;

const params = { computer: ComputerId };

export const computerGroup = HttpApiGroup.make("computer")
  .annotate(OpenApi.Title, "Computers")
  .annotate(
    OpenApi.Description,
    "The calling member's computers, which run their supervisor turns with their own Claude Code or Codex sign-in. A member sees and changes only their own computers; another member's computer is not found. Each change emits a `computer` change notice. A supervisor turn can't call any of these operations.",
  )
  .add(
    HttpApiEndpoint.get("computers", "/api/computers", {
      error: computerErrors,
      success: ComputersView,
    })
      .annotate(StaleOn, staleOn({ kind: "computer" }))
      .annotate(OpenApi.Summary, "List your computers")
      .annotate(
        OpenApi.Description,
        "Lists the calling member's computers by name. Each says whether it is connected, and what it last reported about Claude Code and Codex: the version, whether it is new enough, the kind of sign-in, and the models. `available` says whether a turn can run on the computer, or with one of its agents, and `line` is the sentence that a client shows: the agent and its sign-in, or the reason. A credential without a member gets an empty list.",
      ),
    HttpApiEndpoint.put("renameComputer", "/api/computers/:computer/name", {
      error: computerErrors,
      params,
      payload: RenameComputerPayload,
      success: ComputerView,
    })
      .annotate(OpenApi.Summary, "Rename a computer")
      .annotate(
        OpenApi.Description,
        "Changes the name of one of the calling member's computers. The name stays when the computer connects again.",
      ),
    HttpApiEndpoint.delete("removeComputer", "/api/computers/:computer", {
      error: computerErrors,
      params,
    })
      .annotate(OpenApi.Summary, "Remove a computer")
      .annotate(
        OpenApi.Description,
        "Closes the link of one of the calling member's computers and forgets it. A turn that runs there fails, and a turn that waits for it keeps waiting until a member moves or cancels it. The instance refuses the computer's ID from then on, so the computer comes back only with a new one: when a member turns on its switch in the desktop app again, or starts `usine computer` with a new `--id`.",
      ),
    HttpApiEndpoint.post("checkComputer", "/api/computers/:computer/check", {
      error: computerErrors,
      params,
      success: ComputerView,
    })
      .annotate(OpenApi.Summary, "Check a computer's harnesses again")
      .annotate(
        OpenApi.Description,
        "Asks one of the calling member's computers to check Claude Code and Codex again, without a model call, and returns the computer with its new report. Returns 409 `conversation.computer_not_connected` when the computer isn't connected, or doesn't report in time.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(OperatorHttpPolicy);
