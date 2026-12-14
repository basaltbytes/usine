import type { OperatorLogin } from "@usine/core/operator";
import type { ConfigurationEntityId } from "@usine/core/configuration";
import { SupervisorPlacement } from "@usine/agents/supervisor";
import { AccessDenied, type Permission, permits, RequestPermissions } from "@usine/core/access";
import {
  anchorOf,
  bodyText,
  Conversation,
  ConversationId,
  ConversationTitle,
  isOpen,
  MemberPost,
  TurnId,
  defaultFormat,
} from "@usine/core/conversation";
import { EnginePersistenceError } from "@usine/engine/engine";
import { DateTime, Effect, Equal, Option } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type { CurrentInstance } from "../current-instance/current-instance.ts";
import type { ConversationRequest, MessageRequest, Poster } from "./conversations.ts";
import type { EventJournal } from "./events/events.ts";
import type { EventMessage } from "./events/plan.ts";
import { SupervisorNotReady, type SupervisorStatus, UnknownProject } from "./model.ts";
import { ConversationNotFound, type ConversationStore } from "./store.ts";

/** The first non-blank line of `text`, at most 80 characters. */
const titleOf = (text: string) => {
  const line = text
    .split("\n")
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate !== "");
  return ConversationTitle.make(line === undefined ? "Conversation" : line.slice(0, 80));
};

export interface QueuedMessage {
  readonly conversation: Conversation;
  readonly turn: TurnId;
  readonly at: DateTime.Utc;
  readonly member: OperatorLogin;
  readonly queuedBehind: number;
  readonly rules: ReadonlyArray<ConfigurationEntityId>;
}

export const posting = Effect.fn("Conversations.posting")(function* (
  store: ConversationStore["Service"],
  instances: CurrentInstance["Service"],
  status: Effect.Effect<SupervisorStatus>,
) {
  const placement = yield* SupervisorPlacement;
  const digest = yield* Digest.Digest;
  const newId = (yield* SecureRandom.SecureRandom).uuidV4();
  const now = DateTime.now;
  const requireReady = Effect.gen(function* () {
    const current = yield* status;
    if (current._tag === "SupervisorReady") return;
    yield* Effect.logInfo("Supervisor message refused: setup required", {
      reason: current.reason,
    });
    return yield* SupervisorNotReady.make({ message: current.reason });
  });
  /** Refuses a member whom the supervisor's placement doesn't admit, before anything is stored. */
  const requireAdmitted = Effect.gen(function* () {
    const grants = yield* RequestPermissions;
    const refusal = placement.refusal(grants);
    if (Option.isNone(refusal)) return;
    yield* Effect.logInfo("Supervisor message refused: the placement doesn't admit the member", {
      placement: placement.kind,
      reason: refusal.value.message,
    });
    return yield* SupervisorNotReady.make({ message: refusal.value.message });
  });
  const requireOn = Effect.fn("Conversations.requireOn")(function* (
    permission: Permission,
    conversation: Conversation,
  ) {
    const grants = yield* RequestPermissions;
    if (permits(grants, permission, conversation.scope)) return;
    yield* Effect.logWarning("Conversation permission refused", {
      conversation: conversation.id,
      permission,
    });
    return yield* AccessDenied.make({ permission });
  });
  /** The record of `id`, or not found when it is absent or the member can't read it. */
  const readable = Effect.fn("Conversations.readable")(function* (id: ConversationId) {
    const record = yield* store.get(id);
    const grants = yield* RequestPermissions;
    if (Option.isSome(record) && permits(grants, "read", record.value.conversation.scope))
      return record.value;
    return yield* ConversationNotFound.make({ conversation: id });
  });

  const start = Effect.fn("Conversations.start")(function* (
    request: ConversationRequest,
    { member, credential }: Poster,
  ) {
    yield* Effect.annotateCurrentSpan({ member: member.login });
    const grants = yield* RequestPermissions;
    if (!permits(grants, "operate", request.scope)) {
      yield* Effect.logWarning("Conversation start refused", { member: member.login });
      return yield* AccessDenied.make({ permission: "operate" });
    }
    if (request.scope._tag === "Project") {
      const project = request.scope.project;
      const { config } = yield* instances.get;
      if (!config.projects.some(({ id }) => id === project))
        return yield* UnknownProject.make({ message: `Project ${project} doesn't exist.` });
    }
    yield* requireReady;
    yield* requireAdmitted;
    const anchor = yield* Effect.transposeOption(
      Option.map(request.anchor, ({ kind, reference }) => anchorOf(kind, reference)),
    ).pipe(Effect.provideService(Digest.Digest, digest));
    const at = yield* now;
    const text = yield* bodyText(request.message.body);
    const newConversation = yield* newId;
    const conversationId = ConversationId.make(newConversation);
    const firstTurn = yield* newId;
    const turnId = TurnId.make(firstTurn);
    const conversation = Conversation.make({
      id: conversationId,
      title: Option.getOrElse(request.title, () => titleOf(text)),
      scope: request.scope,
      anchor,
      createdBy: member.login,
      createdAt: at,
    });
    const record = yield* store.create(
      conversation,
      MemberPost.make({
        conversation: conversationId,
        turn: turnId,
        member,
        credential,
        ...request.message,
        at,
      }),
    );

    return {
      value: record,
      conversation,
      turn: turnId,
      at,
      member: member.login,
      queuedBehind: 0,
      rules: [],
    };
  });
  const post = Effect.fn("Conversations.post")(function* (
    id: ConversationId,
    message: MessageRequest,
    { member, credential }: Poster,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation: id, member: member.login });
    const record = yield* readable(id);
    yield* requireOn("operate", record.conversation);
    yield* requireReady;
    yield* requireAdmitted;
    const newTurn = yield* newId;
    const turnId = TurnId.make(newTurn);
    const at = yield* now;
    const posted = yield* store.post(
      MemberPost.make({
        conversation: id,
        turn: turnId,
        member,
        credential,
        ...message,
        at,
      }),
    );

    return {
      value: posted,
      conversation: record.conversation,
      turn: turnId,
      at,
      member: member.login,
      queuedBehind: record.turns.filter(isOpen).length,
      rules: [],
    };
  });
  const postEvent = Effect.fn("Conversations.postEvent")(
    function* (
      { subscription, kind, reference, body }: EventMessage,
      journal: EventJournal["Service"],
    ) {
      const { rule, saver, grants } = subscription;
      yield* Effect.annotateCurrentSpan({ rule: rule.name, member: saver.member.id });
      const anchor = yield* anchorOf(kind, reference).pipe(
        Effect.provideService(Digest.Digest, digest),
      );
      const existing = (yield* store.list(Option.some(anchor.key), Option.none())).find(
        ({ conversation }) => Equal.equals(conversation.scope, rule.scope),
      );
      const message = {
        format: defaultFormat,
        reply: defaultFormat,
        body,
        automatic: true,
      } as const;
      if (existing !== undefined) {
        const { id } = existing.conversation;
        if (yield* journal.busy(id)) {
          yield* Effect.logInfo("Deferred supervisor matches while an event turn is open", {
            conversation: id,
            rule: rule.name,
          });
          return Option.none<QueuedMessage>();
        }
        return yield* post(id, message, saver).pipe(
          Effect.provideService(RequestPermissions, grants),
          Effect.asSome,
        );
      }
      const request = {
        scope: rule.scope,
        anchor: Option.some({ kind, reference }),
        title: Option.some(ConversationTitle.make(rule.name.slice(0, 200))),
        message,
      };
      return yield* start(request, saver).pipe(
        Effect.provideService(RequestPermissions, grants),
        Effect.asSome,
      );
    },
    (effect, { subscription: { rule, saver } }) =>
      effect.pipe(
        Effect.catchTag(
          ["AccessDenied", "SupervisorNotReady", "UnknownProject", "ConversationNotFound"],
          (refusal) =>
            Effect.logInfo("Deferred supervisor matches after a posting refusal", {
              rule: rule.name,
              member: saver.member.id,
              reason: refusal._tag,
            }).pipe(Effect.as(Option.none<QueuedMessage>())),
        ),
        Effect.catchTag("ConversationStoreError", ({ operation, cause }) =>
          Effect.fail(EnginePersistenceError.make({ operation, cause })),
        ),
      ),
  );
  return { start, post, readable, requireOn, postEvent };
});
