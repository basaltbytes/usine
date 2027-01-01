// @module-tag timing
import { NodeCrypto, NodeServices, NodeWS } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
  type ComputerMessage,
  decodeInstanceFrame,
  encodeComputerFrame,
  type InstanceMessage,
  LINK_MAX_DOWNLOADS,
  LINK_MAX_FRAME_BYTES,
  LINK_PATH,
  LINK_PING_MILLIS,
  LINK_PROTOCOL,
  sourcePath,
} from "@usine/api/computer/link";
import { StoreFailed } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { administratorPermissions, PermissionGrant, ProjectScope } from "@usine/core/access";
import { Harness, ModelId } from "@usine/core/agent/brain";
import {
  ComputerId,
  ComputerName,
  HarnessReport,
  instancePlace,
  MAX_COMPUTERS,
  OfferedModel,
  SignInLabel,
} from "@usine/core/computer";
import { InstanceDirectory } from "@usine/core/instance";
import { MessageCode } from "@usine/core/message";
import { OperationName, PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { sqliteComputerStoreLayer } from "@usine/orchestrator/computers/sqlite";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Queue,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { SESSION_COOKIE } from "../../src/auth/cookies.ts";
import { secretHash } from "../../src/auth/crypto.ts";
import { OperationId, type TokenHash, TokenName } from "../../src/auth/model.ts";
import { alice } from "../auth/fixture.ts";
import { linkToken } from "../auth/requests.ts";
import {
  alpha,
  laptopId,
  onLaptop,
  repository,
  revision,
  serve,
  serveWith,
  text,
  untilState,
} from "./fixture.ts";

const TIMEOUT = 60_000;
const platform = Effect.provide([
  NodeServices.layer,
  NodeCrypto.layer,
  FetchHttpClient.layer,
  NodeWS.layerWebSocketConstructor,
]);

const operator = (["read", "operate"] as const).map((permission) =>
  PermissionGrant.make({ permission, scope: alpha }),
);

/** The report of a Codex that can run turns. */
const ready = HarnessReport.make({
  harness: Harness.make("codex"),
  found: true,
  version: Option.some("0.177.1"),
  minimumVersion: "0.164.0",
  meetsMinimum: true,
  signedIn: true,
  signIn: Option.some(SignInLabel.make("ChatGPT Plus")),
  problem: Option.none(),
  models: [OfferedModel.make({ id: ModelId.make("gpt-6-astra"), label: "GPT-6 Astra" })],
});

/** The link of a computer that a test speaks for, without a harness. */
const openLink = Effect.fn(function* (
  origin: string,
  token: Redacted.Redacted<string>,
  computer = laptopId,
) {
  const socket = yield* Socket.makeWebSocket(`${origin.replace("http", "ws")}${LINK_PATH}`, {
    headers: { authorization: `Bearer ${Redacted.value(token)}` },
  });
  const pull = yield* Socket.readerString(socket);
  const { write } = yield* socket.writer;
  const inbox = yield* Queue.unbounded<InstanceMessage>();
  const closed = yield* Deferred.make<number>();
  yield* pull.pipe(
    Effect.flatMap((frames) => Effect.forEach(frames, (frame) => decodeInstanceFrame(frame))),
    Effect.flatMap((messages) => Queue.offerAll(inbox, messages)),
    Effect.forever,
    Effect.catchTag("SocketError", ({ reason }) =>
      Deferred.succeed(closed, reason._tag === "SocketCloseError" ? reason.code : 0),
    ),
    Effect.forkScoped,
  );
  const send = (message: ComputerMessage) =>
    Effect.flatMap(encodeComputerFrame(message), (frame) => write(frame));
  const take = (tag: InstanceMessage["_tag"]) =>
    Queue.take(inbox).pipe(Effect.repeat({ until: ({ _tag }) => _tag === tag }));
  const greet = send({
    _tag: "Hello",
    protocol: LINK_PROTOCOL,
    version: "0.0.0-test",
    computer,
    name: ComputerName.make("Laptop"),
    harnesses: [ready],
  });
  const hello = Effect.andThen(greet, take("Welcome"));
  /** Waits until the instance closes the link with `code`. */
  const closesWith = (code: number) =>
    Effect.map(Deferred.await(closed), (actual) => assert.strictEqual(actual, code));
  /** The kinds of the messages that the link got and the test didn't take. */
  const received = Effect.map(Queue.clear(inbox), (messages) => messages.map(({ _tag }) => _tag));
  return { write, send, take, greet, hello, closed, closesWith, received };
});

const recheck = OperationName.make("tool.recheck");
const refresh = OperationName.make("tool.refresh");
const plugins = Layer.mock(PluginOperations)({
  loaded: [recheck, refresh].map((name) => ({
    plugin: PluginName.make("tool"),
    label: "Check again",
    descriptor: {
      name,
      label: MessageCode.make("tool.recheck_label"),
      parameters: Schema.Struct({}),
      permission: "read",
      scope: "repository",
      confirm: false,
    },
  })),
});

/**
 * An instance whose store fails to look up one token while `failing` holds it, and answers for
 * every other token.
 */
const serveWithFailingLookup = Effect.gen(function* () {
  const failing = yield* Ref.make(Option.none<TokenHash>());
  const served = yield* serveWith({
    wrapStore: (store) => ({
      ...store,
      authenticate: (hash, ...rest) =>
        Effect.flatMap(Ref.get(failing), (failed) =>
          Option.contains(failed, hash)
            ? Effect.fail(apiError(StoreFailed, { store: "member", operation: "authenticate" }))
            : store.authenticate(hash, ...rest),
        ),
    }),
  });
  const failLookupOf = (token: Redacted.Redacted<string>) =>
    Ref.set(failing, token.pipe(Redacted.value, secretHash, Option.some));
  return { ...served, failLookupOf, recover: Ref.set(failing, Option.none()) };
});

describe("the token of a computer's link", () => {
  it.live(
    "must be a device token that lists every operation that its member can call",
    () =>
      Effect.gen(function* () {
        const { origin, services, signIn } = yield* serveWith({ plugins });
        const { authentication } = services;
        const http = yield* HttpClient.HttpClient;
        /** Asks for a link with the credential in `header`, and returns the status and the body. */
        const ask = Effect.fn(function* (header: Readonly<Record<string, string>>) {
          const answer = yield* http.execute(
            HttpClientRequest.get(`${origin}${LINK_PATH}`).pipe(
              HttpClientRequest.setHeaders(header),
            ),
          );
          return { status: answer.status, body: yield* answer.text };
        });
        const expectRefusal = Effect.fn(function* (
          header: Readonly<Record<string, string>>,
          sentence: string,
          why: string,
        ) {
          const { status, body } = yield* ask(header);
          assert.strictEqual(status, 403, why);
          assert.include(body, sentence, why);
        });
        const memberOnly = "Sign in as a member";
        const lessAccess = "This token has less access than your account";
        const bearer = (secret: Redacted.Redacted<string>) => ({
          authorization: `Bearer ${Redacted.value(secret)}`,
        });

        const link = yield* authentication.link;
        const browser = yield* authentication.consumeLink(linkToken(link), Option.none());
        const session = Redacted.value(browser.secret);
        const page = { cookie: `${SESSION_COOKIE}=${session}` };
        yield* expectRefusal(page, memberOnly, "a page in the member's browser can't open a link");
        yield* expectRefusal(
          bearer(browser.secret),
          memberOnly,
          "a session isn't a device's token",
        );

        const everything = {
          name: TokenName.make("Laptop"),
          scopes: administratorPermissions,
          operations: Option.none(),
          expiresAt: Option.none(),
          pluginOperations: [recheck, refresh],
        };
        const declared = new Map([
          [recheck, "read" as const],
          [refresh, "read" as const],
        ]);
        const limited = yield* authentication.createToken(
          session,
          { ...everything, operations: Option.some([OperationId.make("computer.computers")]) },
          declared,
        );
        yield* expectRefusal(
          bearer(limited.secret),
          lessAccess,
          "a list of operations is a ceiling",
        );
        const { token } = yield* signIn(alice);
        yield* expectRefusal(bearer(token), lessAccess, "the token lists none of the plugin's");
        const partial = yield* authentication.createToken(
          session,
          { ...everything, pluginOperations: [recheck] },
          declared,
        );
        yield* expectRefusal(
          bearer(partial.secret),
          lessAccess,
          "the token lists only one of the two",
        );
        const complete = yield* authentication.createToken(session, everything, declared);
        const admitted = yield* complete.secret.pipe(bearer, ask);
        assert.strictEqual(admitted.status, 426, "the link is a WebSocket");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.effect(
    "closes an open link once it is revoked, or its member has more access",
    () =>
      Effect.gen(function* () {
        let grants: ReadonlyArray<PermissionGrant> = operator;
        const { origin, services, signIn } = yield* serveWith({ permissions: () => grants });
        const { token } = yield* signIn(alice);
        const revoked = yield* openLink(origin, token);
        yield* revoked.hello;
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
        yield* revoked.take("Ping");
        const [stored] = yield* services.store.tokens(alice.id);
        assert(stored !== undefined);
        yield* services.store.revoke(alice.id, stored.id);
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
        yield* revoked.closesWith(4004);

        const again = yield* signIn(alice);
        const promoted = yield* openLink(origin, again.token);
        yield* promoted.hello;
        grants = administratorPermissions;
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
        yield* promoted.closesWith(4004);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "gets nothing of a turn when it is revoked and its check fails",
    () =>
      Effect.gen(function* () {
        const { failLookupOf, origin, services, signIn } = yield* serveWithFailingLookup;
        const { token } = yield* signIn(alice);
        const [stored] = yield* services.store.tokens(alice.id);
        assert(stored !== undefined);
        const link = yield* openLink(origin, token);
        yield* link.hello;
        const { client } = yield* signIn(alice);
        yield* services.store.revoke(alice.id, stored.id);
        yield* failLookupOf(token);
        const { conversation } = yield* client.conversation.startConversation({
          payload: { scope: alpha, message: { ...text("A private question"), place: onLaptop } },
        });
        yield* untilState(client, conversation.id, "Waiting");
        yield* link.closesWith(4004);
        const after = yield* link.received;
        assert.notInclude(after, "OpenSeat");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.effect(
    "loses its link at a ping when its check fails, and opens another once the store answers",
    () =>
      Effect.gen(function* () {
        const { failLookupOf, origin, recover, signIn } = yield* serveWithFailingLookup;
        const { token } = yield* signIn(alice);
        const link = yield* openLink(origin, token);
        yield* link.hello;
        yield* failLookupOf(token);
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
        yield* link.closesWith(4004);
        yield* recover;
        const again = yield* openLink(origin, token);
        yield* again.hello;
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "is checked again before each turn, which waits when it no longer covers its member",
    () =>
      Effect.gen(function* () {
        let grants: ReadonlyArray<PermissionGrant> = operator;
        const { origin, signIn } = yield* serveWith({ permissions: () => grants });
        const { token } = yield* signIn(alice);
        const link = yield* openLink(origin, token);
        yield* link.hello;
        grants = administratorPermissions;
        const { client } = yield* signIn(alice);
        const { conversation } = yield* client.conversation.startConversation({
          payload: { scope: alpha, message: { ...text("What needs me?"), place: onLaptop } },
        });
        yield* untilState(client, conversation.id, "Waiting");
        yield* link.closesWith(4004);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );
});

// Catches a stop that closes links with the code of a refused token or of a server error, one that
// logs a late hello as an error, and one that reads the closed database to refuse it.
it.live(
  "closes an open link, and one that says hello late, as going away when the instance stops",
  () => {
    const problems: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn" || logLevel === "Error") problems.push(message);
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-computers-" });
      const parent = yield* Effect.scope;
      const database = yield* Scope.fork(parent);
      const computers = yield* sqliteComputerStoreLayer.pipe(
        Layer.provide(localSqliteLayer(InstanceDirectory.make(directory))),
        Layer.buildWithScope(database),
      );
      const { origin, signIn, stop } = yield* serveWith({
        computers: Layer.succeedContext(computers),
      });
      const { token } = yield* signIn(alice);
      const open = yield* openLink(origin, token);
      yield* open.hello;
      const late = yield* openLink(origin, token, ComputerId.make("late"));
      yield* stop;
      yield* open.closesWith(1001);
      yield* Scope.close(database, Exit.void);
      yield* late.greet;
      yield* late.closesWith(1001);
    }).pipe(
      // Leaves time in the test timeout to close the instance.
      Effect.timeout("45 seconds"),
      Effect.scoped,
      // The listener closed with the scope, so each link has logged how it ended.
      Effect.andThen(Effect.sync(() => assert.deepStrictEqual(problems, []))),
      Effect.provide(Logger.layer([logger])),
      platform,
    );
  },
  TIMEOUT,
);

it.live(
  "lets only a browser session or a token with all of its member's access use a computer",
  () =>
    Effect.gen(function* () {
      const { clientWith, origin, services, signIn } = yield* serveWith({ plugins });
      const { authentication } = services;
      const linked = yield* authentication.link;
      const browser = yield* authentication.consumeLink(linkToken(linked), Option.none());
      const page = yield* clientWith(browser.secret);
      const declared = new Map([
        [recheck, "read" as const],
        [refresh, "read" as const],
      ]);
      const everything = {
        name: TokenName.make("Laptop"),
        scopes: administratorPermissions,
        operations: Option.none(),
        expiresAt: Option.none(),
        pluginOperations: [recheck, refresh],
      };
      const complete = yield* authentication.createToken(
        Redacted.value(browser.secret),
        everything,
        declared,
      );
      const link = yield* openLink(origin, complete.secret);
      yield* link.hello;
      const params = { computer: laptopId };
      const name = ComputerName.make("Studio");
      const onComputer = { ...text("Read my files"), place: onLaptop };
      const { conversation } = yield* page.conversation.startConversation({
        payload: { scope: alpha, message: onComputer },
      });

      const script = yield* authentication.issueDevice(alice, {
        name: TokenName.make("A script"),
        scopes: operator,
      });
      const narrow = yield* clientWith(script.secret);
      // It has all of the grants, and doesn't list the plugin's operations.
      const { client: unlisted } = yield* signIn(alice);
      const limited = yield* authentication.createToken(
        Redacted.value(browser.secret),
        {
          ...everything,
          operations: Option.some(
            [
              "computer.computers",
              "conversation.startConversation",
              "conversation.postMessage",
            ].map((id) => OperationId.make(id)),
          ),
        },
        declared,
      );
      const ceiling = yield* clientWith(limited.secret);
      for (const { computer, conversation: posting } of [narrow, unlisted, ceiling]) {
        const refused = yield* Effect.all([
          Effect.flip(computer.renameComputer({ params, payload: { name } })),
          Effect.flip(computer.checkComputer({ params })),
          Effect.flip(computer.removeComputer({ params })),
          Effect.flip(
            posting.startConversation({ payload: { scope: alpha, message: onComputer } }),
          ),
          Effect.flip(
            posting.postMessage({
              params: { conversation: conversation.id },
              payload: text("The conversation already runs there"),
            }),
          ),
        ]);
        for (const error of refused) {
          assert("code" in error && error.code === "access.denied");
          assert.strictEqual(error.data.reason, "full_access_required");
          assert.include(error.message, "This token has less access than your account");
        }
        const { computers } = yield* computer.computers();
        assert.lengthOf(computers, 1, "it can still list them");
        yield* posting.postMessage({
          params: { conversation: conversation.id },
          payload: { ...text("On the instance"), place: instancePlace },
        });
        yield* page.conversation.postMessage({
          params: { conversation: conversation.id },
          payload: onComputer,
        });
      }
      const full = yield* clientWith(complete.secret);
      yield* full.computer.renameComputer({ params, payload: { name } });
      yield* full.conversation.startConversation({
        payload: { scope: alpha, message: onComputer },
      });
      yield* page.computer.removeComputer({ params });
    }).pipe(Effect.scoped, platform),
  TIMEOUT,
);

it.live(
  "says that a token has less access than its member when it can't even list the computers",
  () =>
    Effect.gen(function* () {
      const beta = ProjectScope.make({ project: ProjectId.make("beta") });
      let grants: ReadonlyArray<PermissionGrant> = operator;
      const { clientWith, services, signIn } = yield* serveWith({ permissions: () => grants });
      const { authentication } = services;
      const { client: full } = yield* signIn(alice);
      const linked = yield* authentication.link;
      const browser = yield* authentication.consumeLink(linkToken(linked), Option.none());
      const limited = yield* authentication.createToken(Redacted.value(browser.secret), {
        name: TokenName.make("A list of operations"),
        scopes: operator,
        operations: Option.some([OperationId.make("operator.overview")]),
        expiresAt: Option.none(),
        pluginOperations: [],
      });
      const listed = yield* clientWith(limited.secret);
      const outsideList = yield* Effect.flip(listed.computer.computers());
      // The member moves to another project, which the scopes of the token leave out.
      const script = yield* authentication.issueDevice(alice, {
        name: TokenName.make("A script for alpha"),
        scopes: operator,
      });
      const scoped = yield* clientWith(script.secret);
      grants = [PermissionGrant.make({ permission: "read", scope: beta })];
      const outsideScopes = yield* Effect.flip(scoped.computer.computers());
      for (const error of [outsideList, outsideScopes]) {
        assert("code" in error && error.code === "access.denied");
        assert.include(error.message, "This token has less access than your account");
      }
      grants = [];
      const withoutAccess = yield* Effect.flip(full.computer.computers());
      assert("code" in withoutAccess && withoutAccess.code === "access.denied");
      assert.include(withoutAccess.message, "You need the read permission");
    }).pipe(Effect.scoped, platform),
  TIMEOUT,
);

it.live(
  "renames a member's computer, and answers a check with its next report",
  () =>
    Effect.gen(function* () {
      const { origin, signIn } = yield* serve;
      const { client, token } = yield* signIn(alice);
      const link = yield* openLink(origin, token);
      yield* link.hello;
      const params = { computer: laptopId };
      const name = ComputerName.make("Studio");
      yield* client.computer.renameComputer({ params, payload: { name } });
      const { computers } = yield* client.computer.computers();
      assert.deepStrictEqual(
        computers.map((listed) => listed.name),
        [name],
      );
      const checking = yield* client.computer.checkComputer({ params }).pipe(Effect.forkScoped);
      yield* link.take("CheckHarnesses");
      const report = HarnessReport.make({ ...ready, signedIn: false, signIn: Option.none() });
      yield* link.send({ _tag: "HarnessesChecked", harnesses: [report] });
      const checked = yield* Fiber.join(checking);
      assert.deepStrictEqual(checked.harnesses, [
        { ...report, available: false, line: "Not signed in" },
      ]);
      assert.deepStrictEqual([checked.available, checked.line], [false, "Not signed in"]);
    }).pipe(Effect.scoped, platform),
  TIMEOUT,
);

describe("the limits of a computer's link", () => {
  it.effect(
    "closes a link that never says hello, and one that goes silent",
    () =>
      Effect.gen(function* () {
        const { origin, signIn } = yield* serve;
        const { token } = yield* signIn(alice);
        const mute = yield* openLink(origin, token);
        // The server can start its deadline only after the test's socket opened.
        yield* TestClock.adjust("30 seconds").pipe(
          Effect.andThen(TestClock.withLive(Effect.sleep("10 millis"))),
          Effect.andThen(Deferred.isDone(mute.closed)),
          Effect.repeat({ until: (done) => done }),
        );
        const silent = yield* openLink(origin, token);
        yield* silent.hello;
        for (let ping = 0; ping < 3; ping += 1) {
          yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
          yield* silent.take("Ping");
        }
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
        yield* silent.closesWith(4003);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "refuses the 21st computer of a member, and says why",
    () =>
      Effect.gen(function* () {
        const { origin, signIn } = yield* serve;
        const { token } = yield* signIn(alice);
        for (let index = 0; index < MAX_COMPUTERS; index += 1) {
          const link = yield* openLink(origin, token, ComputerId.make(`computer-${index}`));
          yield* link.hello;
        }
        const refused = yield* openLink(origin, token, ComputerId.make("one-more"));
        yield* refused.greet;
        const ended = yield* refused.take("LinkEnded");
        assert.deepInclude(ended, { reason: "limit" });
        yield* refused.closesWith(4001);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "closes a link on a frame larger than any message",
    () =>
      Effect.gen(function* () {
        const { origin, signIn } = yield* serve;
        const { token } = yield* signIn(alice);
        const link = yield* openLink(origin, token);
        yield* link.hello;
        yield* link.write("x".repeat(LINK_MAX_FRAME_BYTES + 1));
        yield* link.closesWith(1009);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "sends a computer only so many sources at once",
    () =>
      Effect.gen(function* () {
        const { origin, signIn, sources } = yield* serve;
        const fs = yield* FileSystem.FileSystem;
        const random = yield* SecureRandom.SecureRandom;
        // Larger than the buffers in between, so an archive that nobody reads stays on its way.
        const block = yield* random.randomBytes(1024 * 1024);
        yield* Stream.make(block).pipe(
          Stream.repeat(Schedule.recurs(39)),
          Stream.run(fs.sink(`${sources}/large.bin`)),
        );
        const { client, token } = yield* signIn(alice);
        const link = yield* openLink(origin, token);
        yield* link.hello;
        yield* client.conversation.startConversation({
          payload: { scope: alpha, message: { ...text("Read it"), place: onLaptop } },
        });
        yield* link.take("OpenSeat");
        const http = yield* HttpClient.HttpClient;
        const download = http.execute(
          HttpClientRequest.get(`${origin}${sourcePath(laptopId, repository, revision)}`).pipe(
            HttpClientRequest.bearerToken(token),
          ),
        );
        const running = yield* Effect.replicateEffect(download, LINK_MAX_DOWNLOADS);
        assert.isTrue(running.every(({ status }) => status === 200));
        const refused = yield* download;
        assert.strictEqual(refused.status, 429);
        yield* Effect.forEach(running, ({ stream }) => Stream.runDrain(stream), {
          concurrency: "unbounded",
        });
        const later = yield* download.pipe(
          Effect.repeat({
            until: ({ status }) => status === 200,
            schedule: Schedule.spaced("25 millis"),
          }),
          Effect.timeout("5 seconds"),
          Effect.forkScoped,
        );
        const answer = yield* Fiber.join(later);
        yield* Stream.runDrain(answer.stream);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );
});
