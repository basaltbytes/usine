// @module-tag timing
import { NodeServices, NodeWS } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LINK_PATH, LINK_PROTOCOL, sourcePath } from "@usine/api/computer/link";
import { PermissionGrant } from "@usine/core/access";
import { RunId } from "@usine/core/run";
import { directoryName } from "@usine/executor/supervisor";
import { DateTime, Effect, FileSystem, Option, Redacted, Schedule, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";
import { TokenName } from "../../src/auth/model.ts";
import { alice, bob } from "../auth/fixture.ts";
import {
  alpha,
  computer,
  connected,
  laptopId,
  onLaptop,
  repository,
  revision,
  serve,
  text,
  until,
  untilState,
} from "./fixture.ts";

const TIMEOUT = 60_000;
const platform = Effect.provide([
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeWS.layerWebSocketConstructor,
]);

/** An instance and alice's computer, both in this test's scope. */
const setup = Effect.gen(function* () {
  const instance = yield* serve;
  const laptop = yield* computer;
  const { client, token } = yield* instance.signIn(alice);
  const ask = (body: string) =>
    client.conversation
      .startConversation({ payload: { scope: alpha, message: { ...text(body), place: onLaptop } } })
      .pipe(Effect.map(({ conversation }) => conversation.id));
  return { ...instance, token, client, ask, laptop, start: laptop.start(instance.origin, token) };
});

const lastTurn = <A>(turns: ReadonlyArray<A>) => {
  const turn = turns.at(-1);
  assert(turn !== undefined);
  return turn;
};

describe("a supervisor turn on a member's computer", () => {
  it.live(
    "runs in the computer's process, and its permission answer reaches the harness there",
    () =>
      Effect.gen(function* () {
        const { approvals, ask, client, laptop, opened, requested, signIn, start } = yield* setup;
        yield* start;
        const found = yield* connected(client);
        assert.strictEqual(found.name, "Ada's laptop");
        const codex = found.harnesses.find(({ harness }) => harness === "codex");
        assert.deepStrictEqual(codex?.signIn, Option.some("ChatGPT Plus"));

        const conversation = yield* ask('CALL approve {"runId":"run-1"}');
        const answered = yield* untilState(client, conversation, "Succeeded");
        assert.isEmpty(approvals, "a write waits for the member's permission");
        const [request] = answered.requests;
        assert(request !== undefined);
        const { ranOn } = lastTurn(answered.turns);
        assert.strictEqual(ranOn?.place, "computer");
        assert.strictEqual(ranOn?.member, alice.login);
        assert.deepStrictEqual(ranOn?.computer, Option.some("Ada's laptop"));
        assert.deepStrictEqual(ranOn?.signIn, Option.some("ChatGPT Plus"));
        const { events } = yield* client.conversation.conversationEvents({
          params: { conversation },
          query: {},
        });
        const usage = events.flatMap(({ event }) =>
          event._tag === "SessionTokensUpdated" ? [event] : [],
        );
        assert.isNotEmpty(usage);
        // The home folder names the member's account on their computer.
        const other = yield* signIn(bob);
        const { turns } = yield* other.client.conversation.conversation({
          params: { conversation },
        });
        const { state } = lastTurn(turns);
        assert(state._tag === "Succeeded");
        assert.notProperty(state.session, "cwd");
        assert.isTrue(Option.isNone(state.session.home));
        const seen = yield* other.client.conversation.conversationEvents({
          params: { conversation },
          query: {},
        });
        const sessions = seen.events.flatMap(({ event }) =>
          event._tag === "SessionStarted" ? [event.harnessSession] : [],
        );
        assert.deepStrictEqual(sessions, [Option.none()]);
        assert.deepStrictEqual(lastTurn(usage).ranOn, Option.fromNullishOr(ranOn));

        yield* client.conversation.answerRequest({
          params: { conversation, request: request.id },
          payload: { answer: "once" },
        });
        yield* until(
          client,
          conversation,
          ({ turns }) => turns.length === 2 && turns[1]?.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(approvals, [RunId.make("run-1")]);
        const log = yield* laptop.log;
        const prompts = log.flatMap(({ prompt }) => (prompt === undefined ? [] : [prompt]));
        assert.lengthOf(prompts, 2);
        assert.include(prompts[1], '"answer":"allowed once"');
        const threads = log.flatMap(({ thread }) => (thread === undefined ? [] : [thread]));
        assert.deepStrictEqual(
          threads,
          ["thread/start", "thread/resume"],
          "the second turn resumes the session on the same computer",
        );
        assert.isEmpty(opened, "the instance's own supervisor ran nothing");
        assert.isEmpty(requested, "the instance sent no request to a model provider");
        const others = yield* laptop.others;
        assert.notInclude(others, "codex", "both turns ran the program of --codex");
        const environments = log.flatMap(({ environment }) => environment ?? []);
        assert.include(environments, "HOME");
        assert.notInclude(environments, "ANTHROPIC_API_KEY");
        assert.notInclude(environments, "OPENAI_API_KEY");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "reads the turn's source and attachments, which the computer downloads",
    () =>
      Effect.gen(function* () {
        const { ask, client, start } = yield* setup;
        yield* start;
        yield* connected(client);
        const conversation = yield* ask("READ acme/demo/README.md");
        const read = yield* untilState(client, conversation, "Succeeded");
        assert.include(String(lastTurn(read.messages).body), "The code word is heron.");
        const attached = yield* client.conversation.startConversation({
          payload: {
            scope: alpha,
            message: { ...text("ATTACHED"), place: onLaptop },
            uploads: [
              {
                name: "note.txt",
                mediaType: "text/plain",
                data: new TextEncoder().encode("The other word is egret."),
              },
            ],
          },
        });
        const answered = yield* untilState(client, attached.conversation.id, "Succeeded");
        assert.include(String(lastTurn(answered.messages).body), "The other word is egret.");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "waits for a computer that isn't connected, and runs there or where a member moves it",
    () =>
      Effect.gen(function* () {
        const { ask, client, opened, start } = yield* setup;
        const first = yield* start;
        yield* connected(client);
        yield* first.kill;
        const waiting = yield* ask("What needs me?");
        yield* until(client, waiting, ({ turns }) => {
          const { state } = lastTurn(turns);
          return state._tag === "Waiting" && state.name === "Ada's laptop";
        });
        const moved = yield* ask("What needs me?");
        const { turns } = yield* untilState(client, moved, "Waiting");
        assert.isEmpty(opened);
        yield* client.conversation.moveTurnToInstance({
          params: { conversation: moved, turn: lastTurn(turns).id },
        });
        yield* untilState(client, moved, "Failed");
        assert.lengthOf(opened, 1, "the moved turn ran on the instance");

        yield* start;
        yield* untilState(client, waiting, "Succeeded");
        assert.lengthOf(opened, 1);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "fails when the computer's process dies, and runs again once it is back",
    () =>
      Effect.gen(function* () {
        const { ask, client, laptop, start } = yield* setup;
        const first = yield* start;
        yield* connected(client);
        const conversation = yield* ask("WAIT");
        yield* until(client, conversation, () => true);
        yield* laptop.log.pipe(
          Effect.repeat({
            until: (entries) => entries.some(({ prompt }) => prompt !== undefined),
            schedule: Schedule.spaced("25 millis"),
          }),
        );
        yield* first.kill;
        const failed = yield* untilState(client, conversation, "Failed");
        const { state } = lastTurn(failed.turns);
        assert(state._tag === "Failed" && state.failure._tag === "TurnError");
        assert.strictEqual(
          state.failure.message,
          "Ada's laptop disconnected before the answer was complete.",
        );
        yield* start;
        yield* connected(client);
        yield* client.conversation.postMessage({
          params: { conversation },
          payload: text("What needs me?"),
        });
        yield* untilState(client, conversation, "Succeeded");
        const prompts = yield* laptop.log.pipe(
          Effect.map((log) => log.flatMap(({ prompt }) => (prompt === undefined ? [] : [prompt]))),
        );
        assert.match(prompts.at(-1) ?? "", /WAIT[\s\S]*<\/usine-earlier-messages>/u);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  // Catches a list that loses the mark of a running answer once the member asks again.
  it.live(
    "lists a conversation as running while a later message waits for the answer",
    () =>
      Effect.gen(function* () {
        const { ask, client, start } = yield* setup;
        yield* start;
        yield* connected(client);
        const conversation = yield* ask("WAIT");
        yield* untilState(client, conversation, "Running");
        yield* client.conversation.postMessage({
          params: { conversation },
          payload: text("And then?"),
        });
        const { turns } = yield* client.conversation.conversation({ params: { conversation } });
        assert.deepStrictEqual(
          turns.map(({ state }) => state._tag),
          ["Running", "Queued"],
        );
        const { conversations } = yield* client.conversation.conversations({ query: {} });
        assert.deepStrictEqual(
          conversations.map(({ lastTurn, running }) => [lastTurn?.state._tag, running]),
          [["Queued", true]],
        );
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "goes on in a new session when the harness no longer has the saved one",
    () =>
      Effect.gen(function* () {
        const { ask, client, laptop, start } = yield* setup;
        yield* start;
        yield* connected(client);
        const conversation = yield* ask("Remember the heron.");
        yield* untilState(client, conversation, "Succeeded");
        yield* laptop.forget;
        yield* client.conversation.postMessage({
          params: { conversation },
          payload: text("What needs me?"),
        });
        const { turns } = yield* until(
          client,
          conversation,
          (record) =>
            record.turns.length === 2 &&
            lastTurn(record.turns).state._tag !== "Queued" &&
            lastTurn(record.turns).state._tag !== "Running",
        );
        assert.strictEqual(lastTurn(turns).state._tag, "Succeeded");
        const log = yield* laptop.log;
        const prompts = log.flatMap(({ prompt }) => (prompt === undefined ? [] : [prompt]));
        assert.lengthOf(prompts, 2);
        assert.match(
          prompts.at(-1) ?? "",
          /Remember the heron\.[\s\S]*<\/usine-earlier-messages>[\s\S]*What needs me\?/u,
        );
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "stops the harness's process when a member cancels the turn",
    () =>
      Effect.gen(function* () {
        const { ask, client, laptop, start } = yield* setup;
        yield* start;
        yield* connected(client);
        const conversation = yield* ask("WAIT");
        const log = yield* laptop.log.pipe(
          Effect.repeat({
            until: (entries) => entries.some(({ prompt }) => prompt !== undefined),
            schedule: Schedule.spaced("25 millis"),
          }),
        );
        const { pid } = lastTurn(log.filter(({ thread }) => thread !== undefined));
        assert(pid !== undefined);
        const running = Effect.sync(() => {
          try {
            return process.kill(pid, 0);
          } catch {
            return false;
          }
        });
        const before = yield* running;
        assert.isTrue(before);
        const { turns } = yield* client.conversation.conversation({ params: { conversation } });
        yield* client.conversation.cancelTurn({
          params: { conversation, turn: lastTurn(turns).id },
        });
        yield* untilState(client, conversation, "Canceled");
        yield* running.pipe(
          Effect.repeat({ until: (alive) => !alive, schedule: Schedule.spaced("25 millis") }),
          Effect.timeout("10 seconds"),
        );
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "never runs another member's message on the computer",
    () =>
      Effect.gen(function* () {
        const { ask, client, laptop, opened, signIn, start } = yield* setup;
        yield* start;
        yield* connected(client);
        const conversation = yield* ask("What needs me?");
        yield* untilState(client, conversation, "Succeeded");
        const other = yield* signIn(bob);
        const { computers } = yield* other.client.computer.computers();
        assert.isEmpty(computers, "bob doesn't see alice's computer");
        const refused = yield* other.client.conversation
          .postMessage({
            params: { conversation },
            payload: { ...text("Run on the laptop"), place: onLaptop },
          })
          .pipe(Effect.flip);
        assert.include(refused, { code: "conversation.computer_not_found" });
        yield* other.client.conversation.postMessage({
          params: { conversation },
          payload: text("And me?"),
        });
        yield* untilState(client, conversation, "Failed");
        assert.lengthOf(opened, 1, "bob's turn ran on the instance");
        const log = yield* laptop.log;
        assert.lengthOf(
          log.filter(({ prompt }) => prompt !== undefined),
          1,
        );
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "fails with the harness's usage limit as data, and tells no member whose account it is",
    () =>
      Effect.gen(function* () {
        const { ask, client, origin, signIn, start } = yield* setup;
        yield* start;
        yield* connected(client);
        const conversation = yield* ask("LIMIT");
        const { turns } = yield* untilState(client, conversation, "Failed");
        const { state } = lastTurn(turns);
        assert(state._tag === "Failed");
        assert(state.failure._tag === "LimitReached");
        const resets = DateTime.makeUnsafe(1_800_000_000_000);
        assert.deepStrictEqual(state.failure.resetsAt, Option.some(resets));
        const other = yield* signIn(bob);
        const http = yield* HttpClient.HttpClient;
        const answer = yield* http.execute(
          HttpClientRequest.get(`${origin}/api/conversations/${conversation}/events`).pipe(
            HttpClientRequest.bearerToken(other.token),
          ),
        );
        const events = yield* answer.text;
        assert.include(events, '"PoolRateLimitsUpdated"');
        assert.notInclude(events, "ada@example.com");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );
});

describe("the link of a member's computer", () => {
  // Catches the desktop app's connections of two members, which have one ID, on one data folder.
  it.live(
    "runs beside the link of another member with the same ID, each in its own default folder",
    () =>
      Effect.gen(function* () {
        const instance = yield* serve;
        const laptop = yield* computer;
        const members = yield* Effect.forEach([alice, bob], instance.signIn);
        for (const { client, token } of members) {
          yield* laptop.start(instance.origin, token, [], []);
          yield* connected(client);
        }
        for (const { client } of members) {
          const { conversation } = yield* client.conversation.startConversation({
            payload: {
              scope: alpha,
              message: { ...text("READ acme/demo/README.md"), place: onLaptop },
            },
          });
          yield* untilState(client, conversation.id, "Succeeded");
        }
        const fs = yield* FileSystem.FileSystem;
        const files = yield* fs.readDirectory(`${laptop.home}/.usine/computer`, {
          recursive: true,
        });
        const source = `/sources/${directoryName(repository)}/${revision}/README.md`;
        const downloaded = files.filter((file) => file.endsWith(source));
        assert.lengthOf(downloaded, 2, "each link downloaded the source into its own folder");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "is refused on a --data folder that another running link uses, until that one ends",
    () =>
      Effect.gen(function* () {
        const { client, laptop, origin, start, token } = yield* setup;
        const running = yield* start;
        yield* connected(client);
        const second = yield* laptop.start(origin, token);
        const [code, output] = yield* second.ended.pipe(Effect.timeout("10 seconds"));
        assert.strictEqual(code, 1);
        assert.match(
          output,
          /Another running usine computer already uses the data folder \S+\/data\. Stop it, or choose another folder with --data\./u,
        );
        yield* running.kill;
        const third = yield* laptop.start(origin, token, ["--report"]);
        const [report] = yield* third.lines.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.timeout("10 seconds"),
        );
        assert.include(report, '"Connected"');
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "ends the process when the instance refuses the token or the member removes the computer",
    () =>
      Effect.gen(function* () {
        const { client, laptop, origin, start } = yield* setup;
        const refused = yield* laptop.start(origin, Redacted.make("not-a-token"));
        const [refusedCode, refusedOutput] = yield* refused.ended;
        assert.strictEqual(refusedCode, 1);
        assert.include(refusedOutput, "The instance refused this computer: Sign in to continue.");
        const running = yield* start;
        yield* connected(client);
        yield* client.computer.removeComputer({ params: { computer: laptopId } });
        const [code, output] = yield* running.ended;
        assert.strictEqual(code, 1);
        assert.include(output, "A member removed this computer from the instance.");
        const { computers } = yield* client.computer.computers();
        assert.isEmpty(computers);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "refuses a token with less access than its member, and a source that no open turn reads",
    () =>
      Effect.gen(function* () {
        const { origin, services, token } = yield* setup;
        const http = yield* HttpClient.HttpClient;
        const limited = yield* services.authentication.issueDevice(alice, {
          name: TokenName.make("A script"),
          scopes: [PermissionGrant.make({ permission: "read", scope: alpha })],
        });
        const get = (path: string, secret: Redacted.Redacted<string>) =>
          http.execute(
            HttpClientRequest.get(`${origin}${path}`).pipe(HttpClientRequest.bearerToken(secret)),
          );
        const refused = yield* get(LINK_PATH, limited.secret);
        assert.strictEqual(refused.status, 403);
        const reason = yield* refused.text;
        assert.include(reason, "full_access_required");
        const plain = yield* get(LINK_PATH, token);
        assert.strictEqual(plain.status, 426, "the link is a WebSocket");
        const source = yield* get(sourcePath(laptopId, repository, revision), token);
        assert.strictEqual(source.status, 404);
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  it.live(
    "answers another protocol version with the side to update, and closes",
    () =>
      Effect.gen(function* () {
        const { origin, token } = yield* setup;
        const socket = yield* Socket.makeWebSocket(`${origin.replace("http", "ws")}${LINK_PATH}`, {
          headers: { authorization: `Bearer ${Redacted.value(token)}` },
        });
        const pull = yield* Socket.readerString(socket);
        const { write } = yield* socket.writer;
        const hello = { _tag: "Hello", protocol: LINK_PROTOCOL + 1, unknown: true };
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(hello).pipe(
          Effect.flatMap(write),
        );
        const [answer] = yield* pull;
        assert.include(answer, '"_tag":"ProtocolMismatch"');
        assert.include(answer, '"update":"instance"');
        const closed = yield* Effect.flip(pull);
        assert.strictEqual(closed.reason._tag, "SocketCloseError");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );
});
