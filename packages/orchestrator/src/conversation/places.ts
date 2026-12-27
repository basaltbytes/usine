import type { PlacePayload } from "@usine/api/conversation";
import { AccessDenied } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { admitSupervisor } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import {
  type AnySupervisorPlacement,
  refusingPlacement,
  SupervisorPlacement,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import { type GitHubUserId, type PermissionGrant, RequestPermissions } from "@usine/core/access";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import {
  ComputerPlace,
  instancePlace,
  type Place,
  RanOn,
  type SignInLabel,
} from "@usine/core/computer";
import type { Turn } from "@usine/core/conversation";
import { Effect, Option, Result } from "effect";
import { type ComputerLink, type ComputerStoreError, Computers } from "../computers/computers.ts";
import { computerPlacement, harnessRefusal, lastReport } from "../computers/placement.ts";
import type { TurnAccess } from "./access.ts";
import {
  AwaitsComputer,
  ComputerAccessDenied,
  SupervisorNotReady,
  type SupervisorStatus,
} from "./model.ts";
import type { Poster } from "./service.ts";
import { ConversationStoreError } from "./store.ts";

/** Where a member asks a conversation's turns to run. */
export type PlaceRequest = typeof PlacePayload.Type;

/** Where one turn runs, which harness and model run it, and what its record says about it. */
export interface TurnPlacement {
  readonly placement: AnySupervisorPlacement;
  readonly brain: Effect.Effect<BrainSpec, SupervisorUnavailable>;
  /** What the record says when the turn starts, without a sign-in. */
  readonly ranOn: RanOn;
  /**
   * The sign-in that the turn runs with. Read it once the seat is open: a computer that connected
   * with an earlier report sends its new one before that.
   */
  readonly signIn: Effect.Effect<Option.Option<SignInLabel>>;
  /** Gives back the turn's place on its computer, once the turn ended or won't start. */
  readonly release: Effect.Effect<void>;
}

/** What a member reads when their credential has less access than they have. */
const needsFullAccess = apiError(AccessDenied, {
  reason: "full_access_required",
  permission: "operate",
  operation: "conversation.postMessage",
  scope: "any",
  project: "",
}).message;

const storeError = ({ operation, cause }: ComputerStoreError) =>
  ConversationStoreError.make({ operation, cause });

/**
 * Resolves the place of each turn to a supervisor placement: the one that this orchestrator chose
 * at startup, which runs `configured`, or the computer of the turn's member, which runs the brain
 * that they chose there. Past `resolve`, a turn runs the same way everywhere.
 */
export const resolvePlaces = Effect.fn("Conversations.places")(function* (
  configured: Effect.Effect<BrainSpec, SupervisorUnavailable>,
  status: Effect.Effect<SupervisorStatus>,
  access: Pick<TurnAccess["Service"], "usesComputers">,
) {
  const onInstance = yield* SupervisorPlacement;
  const computers = yield* Computers;
  const { catalog } = yield* Harnesses;

  /**
   * The last report of `harness` on the computer of `link`. When that report refuses the harness,
   * the computer checks it again first, since its member can have signed in or updated it.
   */
  const reportOf = Effect.fn("Conversations.harnessReport")(function* (
    link: ComputerLink,
    label: string,
    harness: Harness,
  ) {
    const last = yield* lastReport(link, harness);
    if (Option.isNone(harnessRefusal(last.name, label, last.report))) return last;
    yield* computers.check(link.member, link.id).pipe(
      Effect.catch((error) =>
        Effect.logInfo("A computer didn't check its harness again; using its last report", {
          computer: link.id,
          harness,
          reason: error._tag,
        }),
      ),
    );
    return yield* lastReport(link, harness);
  });

  /**
   * Why `turn` can't run on its member's computer with the credential that posted it, or `None`
   * when it can.
   */
  const accessRefusal = Effect.fn("Conversations.accessRefusal")(function* ({
    id,
    member,
    credential,
  }: Turn) {
    const refusal = yield* access.usesComputers(member, credential).pipe(
      Effect.match({
        onFailure: ({ message }) => Option.some(message),
        onSuccess: (uses) => (uses ? Option.none() : Option.some(needsFullAccess)),
      }),
    );
    if (Option.isSome(refusal))
      yield* Effect.logWarning("Kept a turn from its member's computer: its token can't use it", {
        turn: id,
        member: member.login,
        reason: refusal.value,
      });
    return Option.map(refusal, (message) => SupervisorUnavailable.make({ message }));
  });

  /**
   * Returns where `turn` runs, or fails with `AwaitsComputer` while its computer can't take it.
   * Every turn passes here before it starts. A turn whose credential can't use the member's
   * computer fails with the reason, and doesn't run on the instance instead: only a member changes
   * the place of a turn.
   */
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
        signIn: Effect.succeedNone,
        release: Effect.void,
      } satisfies TurnPlacement;
    const { brain, computer: id } = place;
    // A post checks this too, but the conversation's place can change before the store adds the
    // turn, and the credential can lose access while the turn waits.
    const denied = yield* accessRefusal(turn);
    if (Option.isSome(denied))
      return {
        placement: refusingPlacement(onInstance.kind, denied.value),
        brain: Effect.fail(denied.value),
        ranOn: RanOn.make({
          place: "computer",
          computer: Option.some(place.name),
          member: member.login,
          signIn: Option.none(),
        }),
        signIn: Effect.succeedNone,
        release: Effect.void,
      } satisfies TurnPlacement;
    const link = yield* computers.link(member.id, id);
    const taken = yield* Option.match(link, {
      onNone: () => Effect.succeedNone,
      onSome: (open) => computers.takePlace(open, turn.id),
    });
    if (Option.isNone(link) || Option.isNone(taken)) {
      const computerName = yield* computers.get(member.id, id).pipe(
        Effect.map(({ computer }) => computer.name),
        Effect.catchTags({
          ComputerNotFound: () =>
            Effect.logInfo(
              "The turn's computer was removed; using the name that the member chose",
              {
                turn: turn.id,
                computer: id,
              },
            ).pipe(Effect.as(place.name)),
          ComputerStoreError: ({ operation }) =>
            Effect.logWarning(
              "Could not read the name of the turn's computer; using the name that the member chose",
              { turn: turn.id, computer: id, operation },
            ).pipe(Effect.as(place.name)),
        }),
      );
      return yield* AwaitsComputer.make({
        computer: id,
        computerName,
        full: Option.isSome(link),
      });
    }
    const label = Option.match(catalog.get(brain.harness), {
      onNone: () => brain.harness,
      onSome: (descriptor) => descriptor.label,
    });
    const { name } = yield* reportOf(link.value, label, brain.harness);
    return {
      placement: computerPlacement(link.value, turn, brain, label),
      brain: Effect.succeed(brain),
      ranOn: RanOn.make({
        place: "computer",
        computer: Option.some(name),
        member: member.login,
        signIn: Option.none(),
      }),
      signIn: Effect.map(lastReport(link.value, brain.harness), ({ report }) =>
        Option.flatMap(report, ({ signIn }) => signIn),
      ),
      release: taken.value,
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
   * Refuses a turn that this instance's supervisor can't run for a poster with `grants`. After a
   * failed startup check, the supervisor checks again first, since its cause can be gone.
   */
  const requireInstance = Effect.fn("Conversations.requireInstance")(function* (
    grants: ReadonlyArray<PermissionGrant>,
  ) {
    let current = yield* status;
    if (current._tag !== "SupervisorReady") {
      yield* onInstance.recheck;
      current = yield* status;
    }
    if (current._tag !== "SupervisorReady") {
      yield* Effect.logInfo("Supervisor message refused: setup required", {
        reason: current.reason,
      });
      return yield* SupervisorNotReady.make({ message: current.reason });
    }
    const refusal = onInstance.refusal(grants);
    if (Option.isNone(refusal)) return;
    yield* Effect.logInfo("Supervisor message refused: the placement doesn't admit the member", {
      placement: onInstance.kind,
      reason: refusal.value.message,
    });
    return yield* SupervisorNotReady.make({ message: refusal.value.message });
  });

  /**
   * Refuses a message whose turn would run on the poster's computer, when the poster's credential
   * has less access than they have: the turn can read files there that the credential can't.
   */
  const requireAccess = Effect.fn("Conversations.requireAccess")(function* (
    place: Place,
    { member, credential }: Poster,
  ) {
    if (place._tag === "Instance") return;
    const uses = yield* access
      .usesComputers(member, credential)
      .pipe(
        Effect.catchTag("TurnAccessError", ({ message }) => SupervisorNotReady.make({ message })),
      );
    if (uses) return;
    yield* Effect.logWarning(
      "Supervisor message refused: its token has less access than its member",
      { member: member.login, computer: place.computer },
    );
    return yield* ComputerAccessDenied.make({ computer: place.computer });
  });

  return {
    resolve,
    placeOf,
    requireAccess,
    requireInstance,
    /** Refuses a turn that can't run at `place`. A computer takes every turn, which can wait. */
    requireAt: (place: Place) =>
      place._tag === "Instance" ? Effect.flatMap(RequestPermissions, requireInstance) : Effect.void,
    /** Whether `member` has a computer that they can choose when they post. */
    hasComputer: (member: GitHubUserId) =>
      computers
        .list(member)
        .pipe(Effect.mapBoth({ onSuccess: (all) => all.length > 0, onFailure: storeError })),
  };
});
export type Places = Effect.Success<ReturnType<typeof resolvePlaces>>;
