import type { Hello, ComputerMessage, InstanceMessage } from "@usine/api/computer/link";
import type { SupervisorSource } from "@usine/agents/supervisor";
import type { GitHubUserId } from "@usine/core/access";
import { ChangeBus } from "@usine/core/changes";
import { ComputerId, type ComputerName, type HarnessReport } from "@usine/core/computer";
import type { TurnId } from "@usine/core/conversation";
import { jsonKey } from "@usine/core/json-key";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import {
  type Brand,
  Context,
  DateTime,
  Deferred,
  Effect,
  Layer,
  Option,
  PubSub,
  Queue,
  Ref,
  Schema,
  type Scope,
} from "effect";
import type { ComputerLink, LinkedTurn, LinkEnd } from "./link.ts";
import { type Computer, ComputerStore, type ComputerStoreError } from "./store.ts";

export { Computer, ComputerStore, ComputerStoreError } from "./store.ts";
export type { ComputerLink, LinkEnd } from "./link.ts";

/** The member has no computer with this ID. */
export class ComputerNotFound extends Schema.TaggedError<
  ComputerNotFound,
  Brand.Brand<"@usine/orchestrator/computers/computers/ComputerNotFound">
>("@usine/orchestrator/ComputerNotFound")("ComputerNotFound", { computer: ComputerId }) {}

/** The computer's link isn't open, or it didn't answer in time. */
export class ComputerNotConnected extends Schema.TaggedError<
  ComputerNotConnected,
  Brand.Brand<"@usine/orchestrator/computers/computers/ComputerNotConnected">
>("@usine/orchestrator/ComputerNotConnected")("ComputerNotConnected", {
  computer: ComputerId,
}) {}

/** A stored computer, and whether its link is open. */
export interface ComputerEntry {
  readonly computer: Computer;
  readonly connected: boolean;
}

/** Which computer connected. */
export interface Connection {
  readonly member: GitHubUserId;
  readonly computer: ComputerId;
}

/** The instance's side of an open link. */
export interface OpenedLink {
  readonly name: ComputerName;
  /** Handles one message from the computer. */
  readonly receive: (message: ComputerMessage) => Effect.Effect<void>;
  /** Completes when the instance ends the link, with the reason. */
  readonly ended: Effect.Effect<LinkEnd>;
}

/** How long a computer has to check its harnesses again. */
const CHECK_TIMEOUT = "60 seconds";

/**
 * Members' computers and their open links. Everything here is per member: a computer ID means the
 * computer of the member who asks, never another member's.
 */
export class Computers extends Context.Service<
  Computers,
  {
    readonly list: (
      member: GitHubUserId,
    ) => Effect.Effect<ReadonlyArray<ComputerEntry>, ComputerStoreError>;
    readonly get: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<ComputerEntry, ComputerNotFound | ComputerStoreError>;
    readonly rename: (
      member: GitHubUserId,
      id: ComputerId,
      name: ComputerName,
    ) => Effect.Effect<ComputerEntry, ComputerNotFound | ComputerStoreError>;
    /** Forgets the computer and ends its link, which fails its running turns. */
    readonly remove: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<void, ComputerNotFound | ComputerStoreError>;
    /** Has the computer check its harnesses again, and returns it with the new report. */
    readonly check: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<ComputerEntry, ComputerNotFound | ComputerNotConnected | ComputerStoreError>;
    /**
     * Opens the link of the computer that said `hello`, whose messages `send` delivers, until the
     * scope closes. It ends an older link of the same computer. Closing the scope fails the turns
     * that run there.
     */
    readonly connect: (
      member: GitHubUserId,
      hello: Hello,
      send: (message: InstanceMessage) => Effect.Effect<void>,
    ) => Effect.Effect<OpenedLink, ComputerStoreError, Scope.Scope>;
    /** The open link of a computer, if it is connected. */
    readonly link: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<Option.Option<ComputerLink>>;
    /** Each computer that connects from now on. */
    readonly connections: Effect.Effect<PubSub.Subscription<Connection>, never, Scope.Scope>;
    /** The source that an open turn of the computer reads, or `None` when no turn does. */
    readonly source: (
      member: GitHubUserId,
      id: ComputerId,
      repository: RepositoryName,
      revision: CommitSha,
    ) => Effect.Effect<Option.Option<SupervisorSource>>;
  }
>()("@usine/orchestrator/computers/computers") {}

const keyOf = (member: GitHubUserId, id: ComputerId) => jsonKey([member, id]);

/** Keeps the links of this orchestrator process, and the computers in `ComputerStore`. */
export const computersLayer = Layer.effect(
  Computers,
  Effect.gen(function* () {
    const store = yield* ComputerStore;
    const bus = yield* ChangeBus;
    const connected = yield* Effect.acquireRelease(PubSub.unbounded<Connection>(), PubSub.shutdown);
    /** The open links, which only the synchronous steps below change. */
    const links = new Map<string, ComputerLink>();
    /** The checks that wait for each link's next report. */
    const checks = new WeakMap<ComputerLink, Set<Deferred.Deferred<void>>>();

    const linkOf = (member: GitHubUserId, id: ComputerId) =>
      Option.fromUndefinedOr(links.get(keyOf(member, id)));
    const notify = (member: GitHubUserId) =>
      bus.publish([
        { audience: { _tag: "Readers" }, target: { kind: "computer", id: String(member) } },
      ]);
    const entry = (computer: Computer): ComputerEntry => ({
      computer,
      connected: Option.isSome(linkOf(computer.member, computer.id)),
    });
    const found = (id: ComputerId, computer: Option.Option<Computer>) =>
      Option.match(computer, {
        onNone: () => ComputerNotFound.make({ computer: id }),
        onSome: (value) => Effect.succeed(entry(value)),
      });
    const get = (member: GitHubUserId, id: ComputerId) =>
      Effect.flatMap(store.get(member, id), (computer) => found(id, computer));

    const report = Effect.fn("Computers.report")(function* (
      link: ComputerLink,
      harnesses: ReadonlyArray<HarnessReport>,
    ) {
      const at = yield* DateTime.now;
      const { name } = yield* Ref.get(link.computer);
      yield* store.see({ member: link.member, id: link.id, name, harnesses, at }).pipe(
        Effect.flatMap((computer) => Ref.set(link.computer, computer)),
        Effect.catchTag("ComputerStoreError", ({ operation }) =>
          Effect.logError("Computer report not stored", { computer: link.id, operation }),
        ),
      );
      for (const waiting of checks.get(link) ?? []) yield* Deferred.succeed(waiting, undefined);
      yield* notify(link.member);
    });

    const receive = (link: ComputerLink) => (message: ComputerMessage) => {
      switch (message._tag) {
        case "Ping":
          return Effect.void;
        case "Hello":
          return Effect.logWarning("Ignored a second hello on a computer link", {
            computer: link.id,
          });
        case "HarnessesChecked":
          return report(link, message.harnesses);
        default: {
          const turn = link.turns.get(message.turn);
          return turn === undefined
            ? Effect.logDebug("Ignored a computer's message about a turn that ended", {
                computer: link.id,
                turn: message.turn,
                message: message._tag,
              })
            : Effect.asVoid(Queue.offer(turn.messages, message));
        }
      }
    };

    const disconnect = Effect.fn("Computers.disconnect")(function* (link: ComputerLink) {
      const { member, id, turns } = link;
      const key = keyOf(member, id);
      const end = yield* Deferred.poll(link.end);
      if (links.get(key) === link) links.delete(key);
      for (const { messages } of turns.values()) yield* Queue.end(messages);
      // A computer that its member removed stays removed, and a newer link stores its own report.
      if (Option.isNone(end)) {
        const at = yield* DateTime.now;
        const { name, harnesses } = yield* Ref.get(link.computer);
        yield* store
          .see({ member, id, name, harnesses, at })
          .pipe(
            Effect.catchTag("ComputerStoreError", ({ operation }) =>
              Effect.logError("Computer's last connection not stored", { computer: id, operation }),
            ),
          );
      }
      yield* Effect.logInfo("Computer disconnected", {
        member,
        computer: id,
        turns: turns.size,
      });
      yield* notify(member);
    });

    /** Ends `link` for good. Its turns end now, since the computer can be out of reach. */
    const end = Effect.fn("Computers.end")(function* (link: ComputerLink, reason: LinkEnd) {
      links.delete(keyOf(link.member, link.id));
      yield* Deferred.succeed(link.end, reason);
      for (const { messages } of link.turns.values()) yield* Queue.end(messages);
      yield* Effect.logInfo("Ended a computer's link", { computer: link.id, reason });
    });

    return Computers.of({
      list: Effect.fn("Computers.list")(function* (member) {
        yield* Effect.annotateCurrentSpan({ member });
        const all = yield* store.list(member);
        return all.map(entry);
      }),
      get: Effect.fn("Computers.get")(get),
      rename: Effect.fn("Computers.rename")(function* (member, id, name) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        const renamed = yield* store.rename(member, id, name);
        const link = linkOf(member, id);
        if (Option.isSome(renamed) && Option.isSome(link))
          yield* Ref.set(link.value.computer, renamed.value);
        const result = yield* found(id, renamed);
        yield* notify(member);
        return result;
      }),
      remove: Effect.fn("Computers.remove")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        const link = linkOf(member, id);
        if (Option.isSome(link)) yield* end(link.value, "removed");
        if (!(yield* store.remove(member, id)))
          return yield* ComputerNotFound.make({ computer: id });
        yield* Effect.logInfo("Removed a member's computer", { member, computer: id });
        yield* notify(member);
      }),
      check: Effect.fn("Computers.check")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        yield* get(member, id);
        const link = linkOf(member, id);
        if (Option.isNone(link)) return yield* ComputerNotConnected.make({ computer: id });
        const waiting = checks.get(link.value) ?? new Set();
        checks.set(link.value, waiting);
        const reported = yield* Deferred.make<void>();
        waiting.add(reported);
        yield* link.value.send({ _tag: "CheckHarnesses" });
        yield* Deferred.await(reported).pipe(
          Effect.timeoutOrElse({
            duration: CHECK_TIMEOUT,
            orElse: () => ComputerNotConnected.make({ computer: id }),
          }),
          Effect.ensuring(Effect.sync(() => waiting.delete(reported))),
        );
        return yield* get(member, id);
      }),
      connect: Effect.fn("Computers.connect")(function* (member, hello, send) {
        const { computer: id, name, harnesses, version } = hello;
        yield* Effect.annotateCurrentSpan({ member, computer: id, version });
        const at = yield* DateTime.now;
        const computer = yield* store.see({ member, id, name, harnesses, at });
        const key = keyOf(member, id);
        const link: ComputerLink = {
          member,
          id,
          computer: yield* Ref.make(computer),
          send,
          turns: new Map<TurnId, LinkedTurn>(),
          isOpen: () => links.get(key) === link,
          end: yield* Deferred.make<LinkEnd>(),
        };
        yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const older = linkOf(member, id);
            if (Option.isSome(older)) yield* end(older.value, "replaced");
            links.set(key, link);
          }),
          () => disconnect(link),
        );
        yield* Effect.logInfo("Computer connected", {
          member,
          computer: id,
          name: computer.name,
          version,
          harnesses: harnesses.map((report) => report.harness).join(", "),
        });
        yield* notify(member);
        yield* PubSub.publish(connected, { member, computer: id });
        return { name: computer.name, receive: receive(link), ended: Deferred.await(link.end) };
      }),
      link: (member, id) => Effect.sync(() => linkOf(member, id)),
      connections: PubSub.subscribe(connected),
      source: Effect.fn("Computers.source")(function* (member, id, repository, revision) {
        yield* Effect.annotateCurrentSpan({ member, computer: id, repository, revision });
        return Option.flatMap(linkOf(member, id), ({ turns }) =>
          Option.fromUndefinedOr(
            [...turns.values()]
              .flatMap(({ sources }) => sources)
              .find((source) => source.repository === repository && source.revision === revision),
          ),
        );
      }),
    });
  }),
);
