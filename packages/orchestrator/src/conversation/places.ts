import type { PlacePayload } from "@usine/api/conversation";
import { admitSupervisor } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import {
  type AnySupervisorPlacement,
  SupervisorPlacement,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import { type GitHubUserId, RequestPermissions } from "@usine/core/access";
import type { BrainSpec } from "@usine/core/agent/brain";
import {
  ComputerId,
  ComputerName,
  ComputerPlace,
  instancePlace,
  type Place,
  RanOn,
} from "@usine/core/computer";
import type { Turn } from "@usine/core/conversation";
import { type Brand, Effect, Option, Ref, Result, Schema } from "effect";
import { type ComputerStoreError, Computers } from "../computers/computers.ts";
import { computerPlacement } from "../computers/placement.ts";
import { SupervisorNotReady, type SupervisorStatus } from "./model.ts";
import { ConversationStoreError } from "./store.ts";

/** Where a member asks a conversation's turns to run. */
export type PlaceRequest = typeof PlacePayload.Type;

/** A turn's place can't take it now: its member's computer isn't connected. */
export class AwaitsComputer extends Schema.TaggedError<
  AwaitsComputer,
  Brand.Brand<"@usine/orchestrator/conversation/places/AwaitsComputer">
>("@usine/orchestrator/AwaitsComputer")("AwaitsComputer", {
  computer: ComputerId,
  computerName: ComputerName,
}) {}

/** Where one turn runs, which harness and model run it, and what its record says about it. */
export interface TurnPlacement {
  readonly placement: AnySupervisorPlacement;
  readonly brain: Effect.Effect<BrainSpec, SupervisorUnavailable>;
  readonly ranOn: RanOn;
}

const storeError = ({ operation, cause }: ComputerStoreError) =>
  ConversationStoreError.make({ operation, cause });

/**
 * Resolves the place of each turn to a supervisor placement: the one that this orchestrator chose
 * at startup, which runs `configured`, or the computer of the turn's member, which runs the brain
 * that they chose there. Past `resolve`, a turn runs the same way everywhere.
 */
export const makePlaces = Effect.fn("Conversations.places")(function* (
  configured: Effect.Effect<BrainSpec, SupervisorUnavailable>,
  status: Effect.Effect<SupervisorStatus>,
) {
  const onInstance = yield* SupervisorPlacement;
  const computers = yield* Computers;
  const { catalog } = yield* Harnesses;

  const resolve = Effect.fn("Conversations.resolvePlace")(function* (turn: Turn) {
    const { place, member } = turn;
    yield* Effect.annotateCurrentSpan({ turn: turn.id, place: place._tag });
    if (place._tag === "Instance")
      return {
        placement: onInstance,
        brain: configured,
        ranOn: RanOn.make({
          place: "instance",
          computer: Option.none(),
          member: member.login,
          signIn: Option.none(),
        }),
      } satisfies TurnPlacement;
    const { brain, computer: id } = place;
    const link = yield* computers.link(member.id, id);
    if (Option.isNone(link)) {
      const stored = yield* Effect.option(computers.get(member.id, id));
      return yield* AwaitsComputer.make({
        computer: id,
        computerName: Option.match(stored, {
          onNone: () => place.name,
          onSome: ({ computer }) => computer.name,
        }),
      });
    }
    const { name, harnesses } = yield* Ref.get(link.value.computer);
    const report = harnesses.find(({ harness }) => harness === brain.harness);
    return {
      placement: computerPlacement(link.value, turn, brain),
      brain: Effect.succeed(brain),
      ranOn: RanOn.make({
        place: "computer",
        computer: Option.some(name),
        member: member.login,
        signIn: Option.flatMap(Option.fromUndefinedOr(report), ({ signIn }) => signIn),
      }),
    } satisfies TurnPlacement;
  });

  /**
   * Returns the place that `request` names for a conversation of `member`: only their own
   * computers, with a harness and model that can run the supervisor there.
   */
  const placeOf = Effect.fn("Conversations.placeOf")(function* (
    request: PlaceRequest,
    member: GitHubUserId,
  ) {
    if (request._tag === "Instance") return instancePlace;
    const { brain, computer: id } = request;
    yield* Effect.annotateCurrentSpan({ computer: id, harness: brain.harness, model: brain.model });
    const { computer } = yield* computers
      .get(member, id)
      .pipe(Effect.catchTag("ComputerStoreError", (error) => storeError(error)));
    const admitted = admitSupervisor(catalog, brain, "host-login", "read", "computer");
    if (Result.isFailure(admitted)) {
      yield* Effect.logInfo("Supervisor message refused: its brain can't run on a computer", {
        harness: brain.harness,
        model: brain.model,
        missing: admitted.failure.missing,
      });
      return yield* SupervisorNotReady.make({ message: admitted.failure.message });
    }
    return ComputerPlace.make({ computer: id, name: computer.name, member, brain });
  });

  /**
   * Refuses a turn that this instance's supervisor can't run, or whose poster its placement
   * doesn't admit.
   */
  const requireInstance = Effect.gen(function* () {
    const current = yield* status;
    if (current._tag !== "SupervisorReady") {
      yield* Effect.logInfo("Supervisor message refused: setup required", {
        reason: current.reason,
      });
      return yield* SupervisorNotReady.make({ message: current.reason });
    }
    const grants = yield* RequestPermissions;
    const refusal = onInstance.refusal(grants);
    if (Option.isNone(refusal)) return;
    yield* Effect.logInfo("Supervisor message refused: the placement doesn't admit the member", {
      placement: onInstance.kind,
      reason: refusal.value.message,
    });
    return yield* SupervisorNotReady.make({ message: refusal.value.message });
  });

  return {
    resolve,
    placeOf,
    requireInstance,
    /** Refuses a turn that can't run at `place`. A computer takes every turn, which can wait. */
    requireAt: (place: Place) => (place._tag === "Instance" ? requireInstance : Effect.void),
    /** Whether `member` has a computer that they can choose when they post. */
    hasComputer: (member: GitHubUserId) =>
      computers
        .list(member)
        .pipe(Effect.mapBoth({ onSuccess: (all) => all.length > 0, onFailure: storeError })),
  };
});
export type Places = Effect.Success<ReturnType<typeof makePlaces>>;
