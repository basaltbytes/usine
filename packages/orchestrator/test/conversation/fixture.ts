import { NodeCrypto, NodeServices } from "@effect/platform-node";
import type { Start } from "@usine/agents/harness/contract";
import {
  SupervisorPlacement,
  type SupervisorPlacementService,
  type SupervisorSeat,
  SupervisorSource,
} from "@usine/agents/supervisor";
import { GitHubUserId, PermissionGrant, permits, ProjectScope, TokenId } from "@usine/core/access";
import { ChangeBus, changeBusLayer, type ScopedChange } from "@usine/core/changes";
import {
  AnchorKind,
  AnchorReference,
  defaultFormat,
  MessageBody,
  PostedWithSession,
  PostedWithToken,
  type Turn,
  turnGrants,
  TurnMember,
} from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import type { OperationCall } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { CommitSha } from "@usine/core/repository";
import { Context, Deferred, Effect, Layer, Option, Ref } from "effect";
import { Toolkit } from "effect/ai";
import { computersLayer } from "../../src/computers/computers.ts";
import { memoryComputerStoreLayer } from "../../src/computers/memory.ts";
import { TurnAccess, TurnAccessError, type TurnRequests } from "../../src/conversation/access.ts";
import {
  type ConversationRequest,
  Conversations,
  conversationsLayer,
} from "../../src/conversation/conversations.ts";
import { type Settings, conversationInstance } from "./events/fixture.ts";
import { memoryConversationStoreLayer } from "../../src/conversation/memory.ts";
import { ActingCalls } from "../../src/conversation/permissions/acting.ts";
import { memoryPermissionStoreLayer } from "../../src/conversation/permissions/memory.ts";
import { permissionsLayer } from "../../src/conversation/permissions/permissions.ts";
import type { PermissionStore } from "../../src/conversation/permissions/store.ts";
import type { ComputerStore } from "../../src/computers/store.ts";
import { ConversationStore } from "../../src/conversation/store.ts";
import { SupervisorHandover } from "../../src/conversation/handover.ts";
import { SupervisorSourceTrees } from "../../src/supervisor-sandbox.ts";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { fixedInstance } from "../support/current-instance.ts";
import { available, brain, type Script, scriptedHarness } from "./harness.ts";

export const project = ProjectScope.make({ project: ProjectId.make("factory") });
export const operator = [
  PermissionGrant.make({ permission: "read", scope: project }),
  PermissionGrant.make({ permission: "operate", scope: project }),
];
export const ada = TurnMember.make({ id: GitHubUserId.make(7), login: OperatorLogin.make("ada") });
export const grace = TurnMember.make({
  id: GitHubUserId.make(8),
  login: OperatorLogin.make("grace"),
});
export const as = (member: TurnMember) => ({ member, credential: PostedWithSession.make({}) });
/** A poster with a device token that has less access than `member`. */
export const withNarrowToken = (member: TurnMember) => ({
  member,
  credential: PostedWithToken.make({ tokenId: TokenId.make("narrow") }),
});

export const message = (text: string) => ({
  body: MessageBody.make(text),
  format: defaultFormat,
  reply: defaultFormat,
});
export const request = (text: string): ConversationRequest => ({
  scope: project,
  anchor: Option.some({
    kind: AnchorKind.make("map-pin/v9"),
    reference: AnchorReference.make("tile 4:7"),
  }),
  title: Option.none(),
  message: message(text),
  uploads: [],
});

/** The commit that every turn reads of each repository. */
export const head = CommitSha.make("0123456789abcdef0123456789abcdef01234567");

type ObservedTurn = {
  message: string;
  seat: SupervisorSeat;
  outcomes: TurnRequests["outcomes"];
  /** The tokens that the conversation spent before the turn's session. */
  spent: number | undefined;
};

/** Runs the scripted tool calls before the harness replies, unless the poster lost access. */
const access = (
  grants: Ref.Ref<ReadonlyArray<PermissionGrant>>,
  refused: Ref.Ref<Option.Option<string>>,
  calls: Ref.Ref<ReadonlyArray<OperationCall>>,
  observed: Array<ObservedTurn>,
) => {
  const posterGrants = Effect.gen(function* () {
    const refusal = yield* Ref.get(refused);
    if (Option.isSome(refusal)) return yield* TurnAccessError.make({ message: refusal.value });
    return yield* Ref.get(grants);
  });
  return Layer.succeed(TurnAccess)({
    posterGrants: () => posterGrants,
    usesComputers: (_member, { _tag }) => Effect.succeed(_tag === "PostedWithSession"),
    open: (_member, _credential, scope, requests) =>
      Effect.gen(function* () {
        const current = yield* posterGrants;
        return {
          posterGrants: current,
          grants: turnGrants(scope, current),
          needsYou: ['{"_tag":"ApprovalNeed","runId":"run-1"}'],
          needsTotal: 3,
          run: (run, turn, observe) =>
            Effect.gen(function* () {
              const { message, seat, usage } = turn;
              const spent = Option.getOrUndefined(usage)?.totalTokens;
              observed.push({ message, seat, outcomes: requests.outcomes, spent });
              const pending = yield* Ref.getAndSet(calls, []);
              yield* Effect.forEach(pending, (call, index) =>
                requests.call(call, Option.some(`call-${index}`)).pipe(Effect.orDie),
              );
              const answer = yield* run(turn, Toolkit.empty, observe);
              // The poster can lose access while the session runs.
              yield* posterGrants;
              return answer;
            }),
        };
      }),
  });
};

export interface Setup {
  readonly scripts: Array<Script>;
  readonly settings?: Settings;
  readonly sandbox?: SupervisorPlacementService;
  /** Holds the turns and answers of the start until it completes. */
  readonly released?: Effect.Effect<void>;
  /** Records the change notices instead of a change bus, when given. */
  readonly published?: Array<ScopedChange>;
  /** The directory that holds each repository's exported source; `/sources` by default. */
  readonly sources?: string;
  /** Runs before each turn has its sources. */
  readonly preparing?: Effect.Effect<void>;
  /** The store of the members' computers; an empty one in memory by default. */
  readonly computers?: Layer.Layer<ComputerStore>;
}

/** Runs each allowed call as a success, records it, and gives each member `grants`. */
const acting = (grants: Ref.Ref<ReadonlyArray<PermissionGrant>>, ran: Array<OperationCall>) =>
  Layer.succeed(ActingCalls)({
    access: () =>
      Effect.map(Ref.get(grants), (current) => ({
        permits: ({ permission, scope }) => permits(current, permission, scope),
      })),
    run: (_actor, call) =>
      Effect.sync(() => {
        ran.push(call);
        return { _tag: "Succeeded" as const, result: '{"ok":true}' };
      }),
  });

/**
 * The conversations of one orchestrator process on `store`, with a scripted harness. Building it
 * again on the same store is a restart.
 */
export const conversations = (
  store: Layer.Layer<ConversationStore | PermissionStore>,
  setup: Setup,
) =>
  Effect.gen(function* () {
    const starts: Array<Start> = [];
    const observed: Array<ObservedTurn> = [];
    const ran: Array<OperationCall> = [];
    const grants = yield* Ref.make<ReadonlyArray<PermissionGrant>>(operator);
    const refused = yield* Ref.make(Option.none<string>());
    const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
    const loaded = yield* conversationInstance(setup.settings ?? { supervisor: brain });
    const current = yield* Ref.make(loaded);
    const layer = conversationsLayer.pipe(
      Layer.provideMerge(permissionsLayer),
      Layer.provideMerge(SupervisorHandover.layer(setup.released)),
      Layer.provideMerge(
        computersLayer.pipe(Layer.provide(setup.computers ?? memoryComputerStoreLayer)),
      ),
      Layer.provide(
        Layer.mergeAll(
          store,
          access(grants, refused, calls, observed),
          acting(grants, ran),
          scriptedHarness(setup.scripts, starts),
          Layer.succeed(CurrentInstance)({ ...fixedInstance(loaded), get: Ref.get(current) }),
          Layer.succeed(SupervisorSourceTrees)({
            prepare: (repositories) =>
              Effect.as(
                setup.preparing ?? Effect.void,
                repositories.map((repository) =>
                  SupervisorSource.make({
                    repository,
                    revision: head,
                    directory: `${setup.sources ?? "/sources"}/${repository}`,
                  }),
                ),
              ),
          }),
          setup.published === undefined
            ? changeBusLayer
            : Layer.succeed(ChangeBus, {
                publish: (changes) =>
                  Effect.sync(() => {
                    setup.published?.push(...changes);
                  }),
                open: Effect.die("The test reads no change notices"),
              }),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Layer.provide(Layer.succeed(SupervisorPlacement, setup.sandbox ?? available)),
    );
    return { layer, starts, grants, refused, calls, observed, ran, current };
  });

/** One in-memory store; layers built on it again share its records, as a restart does. */
export const memoryStore = Effect.map(
  Layer.build(Layer.merge(memoryConversationStoreLayer, memoryPermissionStoreLayer)),
  (context) => Layer.succeedContext(context),
);

/** Runs after each read of a conversation, in the call that reads it. */
const AfterRead = Context.Reference<Effect.Effect<void>>("@usine/orchestrator/test/AfterRead", {
  defaultValue: () => Effect.void,
});

/** `store`, whose reads a call can hold with `staleRead`. */
export const holdingReads = (store: Layer.Layer<ConversationStore | PermissionStore>) =>
  Layer.effect(
    ConversationStore,
    Effect.map(ConversationStore, (stored) =>
      ConversationStore.of({
        ...stored,
        get: (id) => Effect.tap(stored.get(id), Effect.flatten(AfterRead)),
      }),
    ),
  ).pipe(Layer.provideMerge(store));

/**
 * Holds what the call that runs `during` it reads of a conversation at its read number `at`. The
 * call goes on with that record, stale by then, after `release`.
 */
export const staleRead = Effect.fnUntraced(function* (at: number) {
  const reads = yield* Ref.make(0);
  const reached = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const hold = Effect.gen(function* () {
    if ((yield* Ref.updateAndGet(reads, (count) => count + 1)) !== at) return;
    yield* Deferred.succeed(reached, undefined);
    yield* Deferred.await(release);
  });
  return { reached, release, during: Effect.provideService(AfterRead, hold) };
});

/** Waits until the stored conversation satisfies `done`. */
export const until = (
  conversation: Parameters<Conversations["Service"]["read"]>[0],
  done: (turns: ReadonlyArray<Turn>) => boolean,
) =>
  Effect.gen(function* () {
    const service = yield* Conversations;
    while (true) {
      const record = yield* service.read(conversation);
      if (done(record.turns)) return record;
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("5 seconds"), Effect.orDie);

/** Waits until the conversation has stored `count` events. */
export const eventsStored = (
  conversation: Parameters<Conversations["Service"]["read"]>[0],
  count: number,
) =>
  Effect.gen(function* () {
    const service = yield* Conversations;
    while (true) {
      const events = yield* service.events(conversation, 0, 100);
      if (events.length >= count) return;
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("5 seconds"), Effect.orDie);
