import { type Hello, type ComputerMessage, LINK_MAX_TURNS } from "@usine/api/computer/link";
import type { SupervisorSource } from "@usine/agents/supervisor";
import type { GitHubUserId } from "@usine/core/access";
import { ChangeBus } from "@usine/core/changes";
import {
  ComputerId,
  type ComputerName,
  type HarnessReport,
  MAX_COMPUTERS,
} from "@usine/core/computer";
import type { TurnId } from "@usine/core/conversation";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import {
  type Brand,
  Clock,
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
  Semaphore,
} from "effect";
import {
  type ComputerLink,
  type LinkChannel,
  type LinkedTurn,
  type LinkEnd,
  linkFrame,
  type Reporting,
} from "./link.ts";
import {
  Computer,
  computerKey,
  ComputerStore,
  type ComputerStoreError,
  type Sighting,
} from "./store.ts";

export { Computer, computerKey, ComputerStore, ComputerStoreError } from "./store.ts";
export { linkFrame } from "./link.ts";
export type { ComputerLink, LinkChannel, LinkEnd, LinkFrame } from "./link.ts";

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

/** The member already has `MAX_COMPUTERS`, so the instance takes no new one. */
export class TooManyComputers extends Schema.TaggedError<
  TooManyComputers,
  Brand.Brand<"@usine/orchestrator/computers/computers/TooManyComputers">
>("@usine/orchestrator/TooManyComputers")("TooManyComputers", {
  computer: ComputerId,
  message: Schema.NonEmptyString,
}) {}

/** The member removed the computer with this ID, so the instance doesn't take it back. */
export class ComputerRemoved extends Schema.TaggedError<
  ComputerRemoved,
  Brand.Brand<"@usine/orchestrator/computers/computers/ComputerRemoved">
>("@usine/orchestrator/ComputerRemoved")("ComputerRemoved", { computer: ComputerId }) {}

/** The instance stops, so it opens no link. The computer can connect again after the restart. */
export class InstanceStopping extends Schema.TaggedError<
  InstanceStopping,
  Brand.Brand<"@usine/orchestrator/computers/computers/InstanceStopping">
>("@usine/orchestrator/InstanceStopping")("InstanceStopping", { computer: ComputerId }) {}

/** A stored computer, and whether its link is open. */
export interface ComputerEntry {
  readonly computer: Computer;
  readonly connected: boolean;
}

/** The computer whose waiting turns look again whether it can take them. */
export interface Vacancy {
  readonly member: GitHubUserId;
  readonly computer: ComputerId;
}

/** The instance's side of an open link. */
export interface OpenedLink {
  readonly name: ComputerName;
  /** Handles one message of `bytes` from the computer. It waits while the message's turn is full. */
  readonly receive: (message: ComputerMessage, bytes: number) => Effect.Effect<void>;
  /** Completes when the instance ends the link, with the reason. */
  readonly ended: Effect.Effect<LinkEnd>;
}

/** How long a computer has to check its harnesses again. */
const CHECK_TIMEOUT = "60 seconds";

/** How soon after a report the instance takes another one that it didn't ask for, in milliseconds. */
const REPORT_INTERVAL = 10_000;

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
    /** Removes the computer for good, and ends its link, which fails its running turns. */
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
     * Opens the link of the computer that said `hello`, which `channel` reaches, until the scope
     * closes. It ends an older link of the same computer, and refuses one that the member removed,
     * a new computer of a member who has `MAX_COMPUTERS`, and every computer once the instance stops.
     * Closing the scope fails the turns that run there.
     */
    readonly connect: (
      member: GitHubUserId,
      hello: Hello,
      channel: LinkChannel,
    ) => Effect.Effect<
      OpenedLink,
      ComputerRemoved | ComputerStoreError | InstanceStopping | TooManyComputers,
      Scope.Scope
    >;
    /**
     * The open link of a computer, if it is connected and its token passes its check now. Ends a
     * link whose token doesn't.
     */
    readonly link: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<Option.Option<ComputerLink>>;
    /**
     * Takes a place on the computer of `link` for `turn`, before the turn starts. Returns the
     * effect that gives it back, or `None` while the computer runs as many turns as it can.
     */
    readonly takePlace: (
      link: ComputerLink,
      turn: TurnId,
    ) => Effect.Effect<Option.Option<Effect.Effect<void>>>;
    /**
     * Each computer whose waiting turns look again from now on: one that connects, that has a place
     * again after it was full, or that was full when its link closed.
     */
    readonly vacancies: Effect.Effect<PubSub.Subscription<Vacancy>, never, Scope.Scope>;
    /** The source that an open turn of the computer reads, or `None` when no turn does. */
    readonly source: (
      member: GitHubUserId,
      id: ComputerId,
      repository: RepositoryName,
      revision: CommitSha,
    ) => Effect.Effect<Option.Option<SupervisorSource>>;
  }
>()("@usine/orchestrator/computers/computers") {}

/**
 * Keeps the links of this orchestrator process, and the computers in `ComputerStore`. When the layer
 * closes, it ends the open links and stores each computer's last connection.
 */
export const computersLayer = Layer.effect(
  Computers,
  Effect.gen(function* () {
    const store = yield* ComputerStore;
    const bus = yield* ChangeBus;
    const vacant = yield* Effect.acquireRelease(PubSub.unbounded<Vacancy>(), PubSub.shutdown);
    /** The open links, which only the synchronous steps below change. */
    const links = new Map<string, ComputerLink>();
    /** The checks that wait for each link's next report. */
    const checks = new WeakMap<
      ComputerLink,
      Set<Deferred.Deferred<void, ComputerNotConnected | ComputerStoreError>>
    >();
    /** Each change of a stored computer runs alone, with its look at the open link. */
    const changes = yield* Semaphore.make(1);
    /** Whether the layer closes, which only `stop` sets, within `changes`. */
    const stopping = yield* Ref.make(false);

    const linkOf = (member: GitHubUserId, id: ComputerId) =>
      Option.fromUndefinedOr(links.get(computerKey(member, id)));
    const notify = (member: GitHubUserId) =>
      bus.publish([
        { audience: { _tag: "Readers" }, target: { kind: "computer", id: String(member) } },
      ]);
    /** `computer` as stored, but with the last report of its open link, which the store can lack. */
    const entry = (computer: Computer): Effect.Effect<ComputerEntry> =>
      Option.match(linkOf(computer.member, computer.id), {
        onNone: () => Effect.succeed({ computer, connected: false }),
        onSome: (link) =>
          Effect.map(Ref.get(link.computer), ({ harnesses }) => ({
            computer: Computer.make({ ...computer, harnesses }),
            connected: true,
          })),
      });
    const found = (id: ComputerId, computer: Option.Option<Computer>) =>
      Option.match(computer, {
        onNone: () => ComputerNotFound.make({ computer: id }),
        onSome: entry,
      });
    const get = (member: GitHubUserId, id: ComputerId) =>
      Effect.flatMap(store.get(member, id), (computer) => found(id, computer));

    /** Completes the checks that wait for a report of `link` with `outcome`. */
    const answerChecks = (
      link: ComputerLink,
      outcome: Effect.Effect<void, ComputerNotConnected | ComputerStoreError>,
    ) =>
      Effect.forEach(checks.get(link) ?? [], (waiting) => Deferred.complete(waiting, outcome), {
        discard: true,
      });
    const seeNow = Effect.fnUntraced(function* (
      link: ComputerLink,
      { name, harnesses }: Pick<Sighting, "name" | "harnesses">,
    ) {
      const at = yield* DateTime.now;
      return yield* store.see({ member: link.member, id: link.id, name, harnesses, at });
    });

    /**
     * Takes a report of `link`, which its turns use even when the store can't write it. Only one that
     * is `requested` answers the checks that wait, and fails them when it isn't stored.
     */
    const report = Effect.fn("Computers.report")(function* (
      link: ComputerLink,
      harnesses: ReadonlyArray<HarnessReport>,
      requested: boolean,
    ) {
      yield* Effect.annotateCurrentSpan({ member: link.member, computer: link.id });
      if (!link.isOpen())
        return yield* Effect.logInfo("Ignored a report on a computer link that ended", {
          member: link.member,
          computer: link.id,
        });
      const reported = yield* Ref.updateAndGet(link.computer, (computer) =>
        Computer.make({ ...computer, harnesses }),
      );
      yield* seeNow(link, reported).pipe(
        Effect.tapError(({ operation }) =>
          Effect.logError("Computer report not stored", { computer: link.id, operation }),
        ),
        Effect.matchEffect({
          onSuccess: () => (requested ? answerChecks(link, Effect.void) : Effect.void),
          onFailure: (error) => (requested ? answerChecks(link, Effect.fail(error)) : Effect.void),
        }),
      );
      yield* notify(link.member);
    }, changes.withPermit);

    /**
     * Whether to take a report that arrives now: one that a check asked for, or a late enough one. A
     * repeated `Hello` isn't an `answer`, so the checks still wait for theirs.
     */
    const takesReport = Effect.fnUntraced(function* (link: ComputerLink, answer: boolean) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(
        link.reporting,
        ({ asked, lastAt }): readonly [boolean, Reporting] => {
          const answers = answer && asked > 0;
          return !answers && Option.exists(lastAt, (at) => now - at < REPORT_INTERVAL)
            ? [false, { asked, lastAt }]
            : [true, { asked: answers ? asked - 1 : asked, lastAt: Option.some(now) }];
        },
      );
    });
    const receiveReport = Effect.fnUntraced(function* (
      link: ComputerLink,
      harnesses: ReadonlyArray<HarnessReport>,
      answer: boolean,
    ) {
      if (yield* takesReport(link, answer)) return yield* report(link, harnesses, answer);
      yield* Effect.logWarning("Ignored a report that followed another one too soon", {
        member: link.member,
        computer: link.id,
      });
    });

    const receive = (link: ComputerLink) => (message: ComputerMessage, bytes: number) => {
      switch (message._tag) {
        case "Ping":
          return Effect.void;
        case "Hello":
          return message.computer === link.id
            ? receiveReport(link, message.harnesses, false)
            : Effect.logWarning("Ignored the hello of another computer on a computer link", {
                member: link.member,
                computer: link.id,
                other: message.computer,
              });
        case "HarnessesChecked":
          return receiveReport(link, message.harnesses, true);
        default: {
          const turn = link.turns.get(message.turn);
          return turn === undefined
            ? Effect.logInfo("Ignored a computer's message about a turn that ended", {
                computer: link.id,
                turn: message.turn,
                message: message._tag,
              })
            : Ref.update(turn.bytes, (sent) => sent + bytes).pipe(
                Effect.andThen(Queue.offer(turn.messages, message)),
                Effect.asVoid,
              );
        }
      }
    };

    /** Takes `link` off the open links, and ends its turns and the checks that wait for it. */
    const close = Effect.fnUntraced(function* (link: ComputerLink) {
      links.delete(computerKey(link.member, link.id));
      // The turns that wait for a place now wait for the computer to connect, and say so.
      if (link.places.size >= LINK_MAX_TURNS)
        yield* PubSub.publish(vacant, { member: link.member, computer: link.id });
      for (const { messages } of link.turns.values()) yield* Queue.end(messages);
      yield* answerChecks(link, ComputerNotConnected.make({ computer: link.id }));
    });
    const storeLastSeen = (link: ComputerLink) =>
      Ref.get(link.computer).pipe(
        Effect.flatMap((computer) => seeNow(link, computer)),
        Effect.catchTag("ComputerStoreError", ({ operation }) =>
          Effect.logError("Computer's last connection not stored", {
            computer: link.id,
            operation,
          }),
        ),
      );

    const disconnect = Effect.fn("Computers.disconnect")(function* (link: ComputerLink) {
      const { member, id, turns } = link;
      yield* Effect.annotateCurrentSpan({ member, computer: id });
      // A computer that its member removed stays removed, and a newer link stores its own report.
      if (link.isOpen()) {
        yield* close(link);
        yield* storeLastSeen(link);
      }
      yield* Effect.logInfo("Computer disconnected", {
        member,
        computer: id,
        turns: turns.size,
      });
      yield* notify(member);
    }, changes.withPermit);

    /**
     * Ends `link` for good, within `changes`. Its turns end now, since the computer can be out of
     * reach.
     */
    const end = Effect.fn("Computers.end")(function* (link: ComputerLink, reason: LinkEnd) {
      yield* Effect.annotateCurrentSpan({ member: link.member, computer: link.id, reason });
      yield* close(link);
      yield* Deferred.succeed(link.end, reason);
      yield* Effect.logInfo("Ended a computer's link", { computer: link.id, reason });
    });

    // The links belong to the HTTP listener, which closes after the store.
    const stop = Effect.fn("Computers.stop")(function* () {
      yield* Ref.set(stopping, true);
      const open = [...links.values()];
      yield* Effect.logInfo("Ending the computers' links: the instance stops", {
        links: open.length,
      });
      for (const link of open) {
        yield* end(link, "stopped");
        yield* storeLastSeen(link);
      }
    }, changes.withPermit);
    yield* Effect.addFinalizer(() => stop());

    return Computers.of({
      list: Effect.fn("Computers.list")(function* (member) {
        yield* Effect.annotateCurrentSpan({ member });
        const all = yield* store.list(member);
        return yield* Effect.forEach(all, entry);
      }),
      get: Effect.fn("Computers.get")(get),
      rename: Effect.fn("Computers.rename")(function* (member, id, name) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        const renamed = yield* store.rename(member, id, name);
        const link = linkOf(member, id);
        if (Option.isSome(renamed) && Option.isSome(link))
          yield* Ref.update(link.value.computer, (computer) =>
            Computer.make({ ...computer, name: renamed.value.name }),
          );
        const result = yield* found(id, renamed);
        yield* notify(member);
        return result;
      }, changes.withPermit),
      remove: Effect.fn("Computers.remove")(
        function* (member, id) {
          yield* Effect.annotateCurrentSpan({ member, computer: id });
          // The store first: a computer that hears of its removal must not come back after a restart.
          if (!(yield* store.remove(member, id)))
            return yield* ComputerNotFound.make({ computer: id });
          const link = linkOf(member, id);
          if (Option.isSome(link)) yield* end(link.value, "removed");
          yield* Effect.logInfo("Removed a member's computer", { member, computer: id });
          yield* notify(member);
          // An interruption between the two would leave the link of a removed computer open.
        },
        Effect.uninterruptible,
        changes.withPermit,
      ),
      check: Effect.fn("Computers.check")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        yield* get(member, id);
        const link = linkOf(member, id);
        if (Option.isNone(link)) return yield* ComputerNotConnected.make({ computer: id });
        const reported = yield* Deferred.make<void, ComputerNotConnected | ComputerStoreError>();
        // The link can have ended since, and then answered the checks that it had.
        if (!link.value.isOpen()) return yield* ComputerNotConnected.make({ computer: id });
        const waiting = checks.get(link.value) ?? new Set();
        checks.set(link.value, waiting);
        waiting.add(reported);
        yield* Ref.update(link.value.reporting, (reporting) => ({
          ...reporting,
          asked: reporting.asked + 1,
        }));
        yield* Effect.flatMap(linkFrame({ _tag: "CheckHarnesses" }), link.value.send);
        yield* Deferred.await(reported).pipe(
          Effect.timeoutOrElse({
            duration: CHECK_TIMEOUT,
            orElse: () => ComputerNotConnected.make({ computer: id }),
          }),
          Effect.ensuring(Effect.sync(() => waiting.delete(reported))),
        );
        return yield* get(member, id);
      }),
      connect: Effect.fn("Computers.connect")(function* (member, hello, channel) {
        const { computer: id, name, harnesses, version } = hello;
        yield* Effect.annotateCurrentSpan({ member, computer: id, version });
        const key = computerKey(member, id);
        const open = Effect.gen(function* () {
          if (yield* Ref.get(stopping)) {
            yield* Effect.logInfo("Refused a computer: the instance stops", {
              member,
              computer: id,
            });
            return yield* InstanceStopping.make({ computer: id });
          }
          if (yield* store.isRemoved(member, id)) {
            yield* Effect.logInfo("Refused a computer that its member removed", {
              member,
              computer: id,
            });
            return yield* ComputerRemoved.make({ computer: id });
          }
          const at = yield* DateTime.now;
          const all = yield* store.list(member);
          if (all.length >= MAX_COMPUTERS && !all.some((computer) => computer.id === id)) {
            yield* Effect.logWarning("Refused a computer beyond those that a member can have", {
              member,
              computer: id,
              limit: MAX_COMPUTERS,
            });
            return yield* TooManyComputers.make({
              computer: id,
              message: `The member already has ${MAX_COMPUTERS} computers`,
            });
          }
          const computer = yield* store.see({ member, id, name, harnesses, at });
          const link: ComputerLink = {
            ...channel,
            member,
            id,
            computer: yield* Ref.make(computer),
            turns: new Map<TurnId, LinkedTurn>(),
            places: new Set<TurnId>(),
            reporting: yield* Ref.make<Reporting>({ asked: 0, lastAt: Option.none() }),
            isOpen: () => links.get(key) === link,
            end: yield* Deferred.make<LinkEnd>(),
          };
          const older = linkOf(member, id);
          if (Option.isSome(older)) yield* end(older.value, "replaced");
          links.set(key, link);
          return { computer, link };
        });
        const { computer, link } = yield* Effect.acquireRelease(
          changes.withPermit(open),
          ({ link }) => disconnect(link),
        );
        yield* Effect.logInfo("Computer connected", {
          member,
          computer: id,
          name: computer.name,
          version,
          harnesses: harnesses.map((report) => report.harness).join(", "),
        });
        yield* notify(member);
        yield* PubSub.publish(vacant, { member, computer: id });
        return { name: computer.name, receive: receive(link), ended: Deferred.await(link.end) };
      }),
      link: Effect.fn("Computers.link")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        const link = linkOf(member, id);
        if (Option.isNone(link)) return link;
        if (yield* link.value.admitted) return Option.filter(link, ({ isOpen }) => isOpen());
        yield* Effect.logWarning("Ending a computer's link whose token didn't pass its check", {
          member,
          computer: id,
        });
        yield* Effect.gen(function* () {
          if (!link.value.isOpen()) return;
          yield* end(link.value, "unauthorized");
          yield* storeLastSeen(link.value);
          yield* notify(member);
        }).pipe(changes.withPermit);
        return Option.none();
      }),
      takePlace: Effect.fn("Computers.takePlace")(function* (link, turn) {
        const { member, id, places } = link;
        yield* Effect.annotateCurrentSpan({ member, computer: id, turn });
        if (places.size >= LINK_MAX_TURNS) {
          yield* Effect.logInfo("A turn waits: its computer runs as many as it can", {
            computer: id,
            turn,
            limit: LINK_MAX_TURNS,
          });
          return Option.none();
        }
        places.add(turn);
        return Option.some(
          Effect.suspend(() => {
            const full = places.size >= LINK_MAX_TURNS;
            places.delete(turn);
            // The turns that wait for a link that closed run when the computer connects again.
            return full && link.isOpen()
              ? Effect.asVoid(PubSub.publish(vacant, { member, computer: id }))
              : Effect.void;
          }),
        );
      }),
      vacancies: PubSub.subscribe(vacant),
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
