import type { ComputerView } from "@usine/api/computer";
import type { AvailabilityView } from "@usine/api/computer/agents";
import { sentence } from "@usine/api/computer/sentences";
import type { ConversationStatusView, PlacePayload } from "@usine/api/conversation";
import { BrainSpec, type Effort, type Harness, ModelId } from "@usine/core/agent/brain";
import { defaultEffort, type ModelCatalog } from "@usine/core/agent/model-catalog";
import {
  type ComputerId,
  type ComputerPlace,
  instancePlace,
  type InstancePlace,
  type Place,
} from "@usine/core/computer";
import type { TurnMember, Waiting } from "@usine/core/conversation";
import { DateTime, Option } from "effect";
import { agoLabel, dayLabel } from "~/lib/strings";
import type { Turn } from "./timeline";

export type Computer = typeof ComputerView.Type;
/** Where a message runs. A computer keeps its name, which outlives its place in the list. */
export type PlaceChoice =
  | InstancePlace
  | (Pick<ComputerPlace, "_tag" | "computer" | "name" | "brain"> & {
      /** Whether the effort is the default one of the model, because the member didn't set it. */
      readonly effortUnset?: boolean;
    });
type SupervisorStatus = typeof ConversationStatusView.Type;

/** Returns the agents of `computer` that can run a turn. The server decides which ones can. */
export const runnableAgents = (computer: Computer): Computer["harnesses"] =>
  computer.harnesses.filter(({ available }) => available);

/** What the **Runs on** control says under a place, and whether a member can choose the place. */
export type PlaceDetail = AvailabilityView;

/** Returns what the member reads about `computer`, whose turns `chosen` runs, if it can. */
export const computerDetail = (computer: Computer, chosen?: Harness): PlaceDetail => {
  const agent = runnableAgents(computer).find(({ harness }) => harness === chosen);
  return {
    line: computer.available && agent !== undefined ? agent.line : computer.line,
    available: computer.available,
  };
};

/** Returns what the list of computers says about `computer` at `now`, in milliseconds. */
export const listedLine = (
  { connected, lastSeen, line }: Pick<Computer, "connected" | "lastSeen" | "line">,
  now: number,
): string =>
  connected
    ? sentence("connectedWith", { line })
    : sentence("lastSeen", { time: agoLabel(DateTime.formatIso(lastSeen), now) });

/** Returns what the member reads about the instance: nothing while it takes their messages. */
export const instanceDetail = (status: SupervisorStatus | undefined): PlaceDetail => {
  if (status?.state === "setup-required")
    return { line: sentence("instanceNotSetUp"), available: false };
  const refusal = status?.refusal ?? null;
  return { line: refusal ?? "", available: status !== undefined && refusal === null };
};

/** What a member chose of a brain. */
export type BrainChoice = {
  readonly harness?: string;
  readonly model?: string;
  readonly effort?: Effort;
};

/**
 * Returns what the member chose of the brain at `place`, with `change`. A model stays only with its
 * agent.
 */
export const changedBrain = (place: PlaceChoice, change: BrainChoice): BrainChoice => {
  if (place._tag === "Instance") return change;
  const { harness, model, effort } = place.brain;
  return {
    harness,
    ...((change.harness ?? harness) === harness && { model }),
    ...(place.effortUnset !== true && { effort }),
    ...change,
  };
};

/**
 * Returns `brain` as far as `computer` can run it. Its agent stays when it can run there, with any
 * model, since an agent can run one that its report doesn't list. Otherwise, it's the first agent
 * that can run, with a model that it reports. Without an effort, `brain` gets the default one of
 * the model in `catalog`. Returns `undefined` when no agent there can run.
 */
const brainOn = (
  catalog: ModelCatalog,
  computer: Computer,
  brain: BrainChoice,
): BrainSpec | undefined => {
  const agents = runnableAgents(computer);
  const chosen = agents.find(({ harness }) => harness === brain.harness);
  const agent = chosen ?? agents[0];
  if (agent === undefined) return undefined;
  const { harness, models } = agent;
  const reported = models.find(({ id }) => id === brain.model) ?? models[0];
  const model = (chosen && brain.model) ?? reported?.id;
  if (model === undefined) return undefined;
  return BrainSpec.make({
    harness,
    model: ModelId.make(model),
    options: { effort: brain.effort ?? defaultEffort(catalog, { harness, model }) },
  });
};

/**
 * Returns `computer` as the place of a message that `chosen` answers, or `undefined` when no agent
 * there can run.
 */
export const onComputer = (
  catalog: ModelCatalog,
  computer: Computer,
  chosen: BrainChoice = {},
): PlaceChoice | undefined => {
  const brain = brainOn(catalog, computer, chosen);
  return (
    brain && {
      _tag: "Computer",
      computer: computer.id,
      name: computer.name,
      brain,
      effortUnset: chosen.effort === undefined,
    }
  );
};

/** Returns `place` as a message names it, without what the server already knows. */
export const placePayload = (place: PlaceChoice): typeof PlacePayload.Type =>
  place._tag === "Computer"
    ? { _tag: "Computer", computer: place.computer, brain: place.brain }
    : place;

/** Returns where a message of `member` runs in a conversation at `place`, without a choice. */
export const placeOf = (place: Place, member: TurnMember | undefined): PlaceChoice =>
  place._tag === "Computer" && place.member === member?.id ? place : instancePlace;

/** Returns where a new conversation runs: the instance, or a computer when only that can run it. */
export const firstPlace = (
  catalog: ModelCatalog,
  instance: PlaceDetail,
  computers: ReadonlyArray<Computer>,
): PlaceChoice => {
  if (instance.available) return instancePlace;
  for (const computer of computers) {
    const place = computer.available ? onComputer(catalog, computer) : undefined;
    if (place !== undefined) return place;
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

/** Returns what a waiting turn waits for: its computer, or a free place on it. */
export const waitingLine = ({ name, full }: Waiting): string =>
  sentence(full === true ? "waitingForPlace" : "waiting", { computer: name });

/**
 * Returns what a waiting turn, a turn that failed on a computer, or one that reached a usage limit
 * says, and what its member can do. Returns `undefined` for any other turn.
 */
export const turnNotice = (
  { place, state }: Pick<Turn, "place" | "state">,
  now: Date,
  timeZone?: Zone,
): TurnNotice | undefined => {
  const remote = place._tag === "Computer";
  if (state._tag === "Waiting")
    return { line: waitingLine(state), actions: ["runOnInstance", "cancel"] };
  if (state._tag !== "Failed") return undefined;
  const { failure } = state;
  if (failure._tag === "LimitReached")
    return {
      line: Option.match(failure.resetsAt, {
        onNone: () => failure.message,
        onSome: (at) => sentence("limitReached", { time: resetTime(at, now, timeZone) }),
      }),
      actions: remote ? ["tryAgain", "runOnInstance"] : ["tryAgain"],
    };
  return failure._tag === "TurnError" && remote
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
