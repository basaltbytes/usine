import type { Harness } from "@usine/core/agent/brain";
import { HarnessReport, harnessReportChecks, MAX_REPORTED_HARNESSES } from "@usine/core/computer";
import { Option, Schema } from "effect";
import { sentence } from "./sentences.ts";

/** Why an agent can't run a turn, from the closest to running to the furthest. */
const REFUSALS = ["noModels", "notSignedIn", "updateRequired", "notInstalled"] as const;
export type AgentRefusal = (typeof REFUSALS)[number];

/** Returns why the agent of `report` can't run a turn, or `None` when it can. */
export const agentRefusal = ({
  found,
  meetsMinimum,
  signedIn,
  models,
}: HarnessReport): Option.Option<AgentRefusal> => {
  if (!found) return Option.some("notInstalled");
  if (!meetsMinimum) return Option.some("updateRequired");
  if (!signedIn) return Option.some("notSignedIn");
  return models.length === 0 ? Option.some("noModels") : Option.none();
};

/** Returns the name of an agent that a computer reports. */
export const agentLabel = (harness: Harness): string => {
  if (harness === "claude") return sentence("agentClaude");
  return harness === "codex" ? sentence("agentCodex") : harness;
};

/** What a member reads about a place or an agent, and whether a turn can run there. */
const detail = {
  available: Schema.Boolean,
  /** The agent and its sign-in, such as `Claude Code · Claude Max`, or why no turn can run. */
  line: Schema.NonEmptyString,
};
export const AvailabilityView = Schema.Struct(detail).annotate({ title: "Availability" });
export type AvailabilityView = typeof AvailabilityView.Type;

/** An agent of a computer: the computer's last report, and whether it can run a turn. */
export const AgentView = Schema.Struct({ ...HarnessReport.fields, ...detail })
  .check(...harnessReportChecks)
  .annotate({ title: "Agent" });
export type AgentView = typeof AgentView.Type;

/** The agents of one computer. */
export const AgentViews = Schema.Array(AgentView).check(Schema.isMaxLength(MAX_REPORTED_HARNESSES));

/** Returns the view of the agent of `report`. */
export const agentView = (report: HarnessReport): AgentView => {
  const refusal = agentRefusal(report);
  return {
    ...report,
    available: Option.isNone(refusal),
    line: Option.match(refusal, {
      onSome: (reason) => sentence(reason),
      onNone: () =>
        Option.match(report.signIn, {
          onNone: () => agentLabel(report.harness),
          onSome: (signIn) => sentence("ready", { agent: agentLabel(report.harness), signIn }),
        }),
    }),
  };
};

const rank = (report: HarnessReport) =>
  Option.match(agentRefusal(report), {
    onNone: () => -1,
    onSome: (reason) => REFUSALS.indexOf(reason),
  });

/**
 * Returns what a member reads about a computer with the agents of `reports`: its first agent that
 * can run a turn, or why the one that is closest to running can't.
 */
export const computerAvailability = (
  connected: boolean,
  reports: ReadonlyArray<HarnessReport>,
): AvailabilityView => {
  if (!connected) return { available: false, line: sentence("notConnected") };
  const [nearest] = [...reports].sort((left, right) => rank(left) - rank(right));
  if (nearest === undefined) return { available: false, line: sentence("notInstalled") };
  const { available, line } = agentView(nearest);
  return { available, line };
};
