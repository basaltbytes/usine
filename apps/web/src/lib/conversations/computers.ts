import type { ComputerView } from "@usine/api/computer";
import { sentence } from "@usine/api/computer/sentences";
import type { ConversationStatusView, PlacePayload } from "@usine/api/conversation";
import { BrainSpec, type Effort, type Harness } from "@usine/core/agent/brain";
import {
  type ComputerId,
  type HarnessReport,
  instancePlace,
  type Place,
} from "@usine/core/computer";
import type { TurnMember } from "@usine/core/conversation";
import { DateTime, Option } from "effect";
import { dayLabel } from "~/lib/strings";
import type { Turn } from "./timeline";

export type Computer = typeof ComputerView.Type;
export type PlaceChoice = typeof PlacePayload.Type;
type SupervisorStatus = typeof ConversationStatusView.Type;

/** Returns the name of an agent that a computer reports. */
export const agentLabel = (harness: Harness): string => {
  if (harness === "claude") return sentence("agentClaude");
  return harness === "codex" ? sentence("agentCodex") : harness;
};

/** Returns whether the agent of `report` can run a turn. */
const canRun = ({ meetsMinimum, signedIn, models }: HarnessReport) =>
  meetsMinimum && signedIn && models.length > 0;

export const runnableAgents = (computer: Computer): ReadonlyArray<HarnessReport> =>
  computer.harnesses.filter(canRun);

/** What the **Runs on** control says under a place, and whether a member can choose the place. */
export interface PlaceDetail {
  readonly line: string;
  readonly available: boolean;
}

/** Returns the line of an agent, or why it can't run. */
const reportLine = ({ harness, found, meetsMinimum, signIn }: HarnessReport): string => {
  if (!found) return sentence("notInstalled");
  if (!meetsMinimum) return sentence("updateRequired");
  return Option.match(signIn, {
    onNone: () => sentence("notSignedIn"),
    onSome: (label) => sentence("ready", { agent: agentLabel(harness), signIn: label }),
  });
};

/** How close an agent is to running: signed out, then old, then not installed. */
const distance = ({ found, meetsMinimum }: HarnessReport) => (meetsMinimum ? 0 : found ? 1 : 2);

/** Returns what the member reads about `computer`, whose turns `chosen` runs, if it can. */
export const computerDetail = (computer: Computer, chosen?: Harness): PlaceDetail => {
  if (!computer.connected) return { line: sentence("notConnected"), available: false };
  const agents = runnableAgents(computer);
  const agent = agents.find(({ harness }) => harness === chosen) ?? agents[0];
  if (agent !== undefined) return { line: reportLine(agent), available: true };
  const [nearest] = [...computer.harnesses].sort((a, b) => distance(a) - distance(b));
  return {
    line: nearest === undefined ? sentence("notInstalled") : reportLine(nearest),
    available: false,
  };
};

/** Returns what the member reads about the instance: nothing while it takes their messages. */
export const instanceDetail = (status: SupervisorStatus | undefined): PlaceDetail => {
  if (status?.state === "setup-required")
    return { line: sentence("instanceNotSetUp"), available: false };
  const refusal = status?.refusal ?? null;
  return { line: refusal ?? "", available: status !== undefined && refusal === null };
};

/**
 * Returns `brain` as far as `computer` can run it: its agent and model when the computer has them,
 * or the first that it has. Returns `undefined` when no agent there can run.
 */
export const brainOn = (
  computer: Computer,
  brain: { readonly harness?: string; readonly model?: string; readonly effort?: Effort } = {},
): BrainSpec | undefined => {
  const agents = runnableAgents(computer);
  const agent = agents.find(({ harness }) => harness === brain.harness) ?? agents[0];
  const model = agent?.models.find(({ id }) => id === brain.model) ?? agent?.models[0];
  if (agent === undefined || model === undefined) return undefined;
  return BrainSpec.make({
    harness: agent.harness,
    model: model.id,
    effort: brain.effort ?? "medium",
  });
};

/** Returns where a message of `member` runs in a conversation at `place`, without a choice. */
export const placeOf = (place: Place, member: TurnMember | undefined): PlaceChoice =>
  place._tag === "Computer" && place.member === member?.id
    ? { _tag: "Computer", computer: place.computer, brain: place.brain }
    : instancePlace;

/** Returns where a new conversation runs: the instance, or a computer when only that can run it. */
export const firstPlace = (
  instance: PlaceDetail,
  computers: ReadonlyArray<Computer>,
): PlaceChoice => {
  if (instance.available) return instancePlace;
  for (const computer of computers) {
    const brain = computer.connected ? brainOn(computer) : undefined;
    if (brain !== undefined) return { _tag: "Computer", computer: computer.id, brain };
  }
  return instancePlace;
};

export const computerOf = (
  computers: ReadonlyArray<Computer>,
  id: ComputerId,
): Computer | undefined => computers.find((computer) => computer.id === id);

/** What a member can do about a turn that waits for a computer or failed. */
export type TurnAction = "runOnInstance" | "cancel" | "tryAgain";

export interface TurnNotice {
  readonly line: string;
  readonly actions: ReadonlyArray<TurnAction>;
}

type Zone = Intl.DateTimeFormatOptions["timeZone"];

/** Returns `at` as a local time such as `3:45 PM`, with its day when that isn't the day of `now`. */
const resetTime = (at: DateTime.Utc, now: Date, timeZone: Zone): string => {
  const date = DateTime.toDateUtc(at);
  const local = (value: Date) => new Date(value.toLocaleString("en-US", { timeZone }));
  const time = date
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone })
    .replace("\u202f", " ");
  const day = dayLabel(local(date));
  return day === dayLabel(local(now)) ? time : sentence("timeOnDay", { time, day });
};

/**
 * Returns what a waiting turn, a turn that failed on a computer, or one that reached a usage limit
 * says, and what its member can do. Returns `undefined` for any other turn.
 */
export const turnNotice = (
  { place, state }: Pick<Turn, "place" | "state">,
  now: Date,
  timeZone?: Zone,
): TurnNotice | undefined => {
  const onComputer = place._tag === "Computer";
  if (state._tag === "Waiting")
    return {
      line: sentence("waiting", { computer: state.name }),
      actions: ["runOnInstance", "cancel"],
    };
  if (state._tag !== "Failed") return undefined;
  const { failure } = state;
  if (failure._tag === "LimitReached")
    return {
      line: Option.match(failure.resetsAt, {
        onNone: () => failure.message,
        onSome: (at) => sentence("limitReached", { time: resetTime(at, now, timeZone) }),
      }),
      actions: onComputer ? ["tryAgain", "runOnInstance"] : ["tryAgain"],
    };
  return failure._tag === "TurnError" && onComputer
    ? { line: failure.message, actions: ["tryAgain"] }
    : undefined;
};

/** Returns where a turn ran and with which kind of account, or `undefined` before it ran. */
export const ranOnLabel = (ranOn: Turn["ranOn"]): string | undefined => {
  if (ranOn === null) return undefined;
  if (Option.isNone(ranOn.computer)) return sentence("ranOnInstance");
  const computer = ranOn.computer.value;
  return Option.match(ranOn.signIn, {
    onNone: () => sentence("ranOnComputer", { computer }),
    onSome: (signIn) => sentence("ranOnComputerWith", { computer, signIn }),
  });
};
