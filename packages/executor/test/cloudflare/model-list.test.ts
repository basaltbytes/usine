// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { modelProviders } from "@usine/core/agent/provider";
import { completes, StubStorage } from "@usine/durable/testing";
import { Effect, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
// The Worker's own modules read the credentials that the executor sent, as the deployed Worker does.
import { SandboxCredentials } from "../../../cloudflare/src/api/api.ts";
import {
  interceptionsFor,
  providerOutbound,
  registrationOf,
} from "../../../cloudflare/src/sandbox/outbound.ts";
import { Executor } from "../../src/executor.ts";
import { mintingProvider } from "../ssh/support.ts";
import { type FakeSandbox, fakeWorker, type ModelListStart } from "./fake-worker.ts";
import {
  ANTHROPIC,
  brain,
  executor,
  OPENAI,
  OWNER,
  request,
  SANDBOX_TEST_TIMEOUT,
  WORKER,
} from "./support.ts";

const claude = request.agent.brain;
const codex = brain(Harness.make("codex")).brain;
const pi = brain(Harness.make("pi")).brain;
/** Brains that preflight checks after `claude` without asking for the models again. */
const otherClaudes = ["claude-unlisted", "claude-unlisted-too"].map((model) =>
  BrainSpec.make({ ...claude, model: ModelId.make(model) }),
);

type Worker = Effect.Success<typeof fakeWorker>;

const both = (worker: Worker) =>
  executor(worker, mintingProvider(), completes, new StubStorage(), [ANTHROPIC, OPENAI]);

/** Records the providers that the sandbox reaches when each check of a harness binary starts. */
const reachedByChecks = ({ state }: Worker) => {
  const reached: Array<ReadonlyArray<string>> = [];
  const { respond } = state;
  state.respond = (sandbox, words, stdin) => {
    if (words.includes("--version")) reached.push(sandbox.providers.at(-1) ?? []);
    return respond(sandbox, words, stdin);
  };
  return reached;
};

/** Collects each sandbox that runs a command, in the order of their first commands. */
const sandboxesOf = ({ state }: Worker) => {
  const sandboxes = new Set<FakeSandbox>();
  const { respond } = state;
  state.respond = (sandbox, words, stdin) => {
    sandboxes.add(sandbox);
    return respond(sandbox, words, stdin);
  };
  return sandboxes;
};

/** Makes each `claude --version` leave a child process that still runs after the check. */
const leaveChildOfClaudeCheck = ({ state }: Worker) => {
  const { respond } = state;
  state.respond = (sandbox, words, stdin) => {
    if (words[0] === "claude" && words.includes("--version"))
      sandbox.processes.add("child of claude --version");
    return respond(sandbox, words, stdin);
  };
};

const decodeGrant = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(SandboxCredentials)),
);

/**
 * Sends the request for models that a harness makes with the environment of `start` through the
 * Worker's handlers for its grant. Returns the hosts that the sandbox can't reach, and the URL and
 * key headers of each request that leaves the Worker.
 */
const listThroughHandlers = Effect.fn(function* (
  { grant, environment }: ModelListStart,
  variables: { readonly baseUrl: string; readonly token: string },
  path: string,
) {
  const credentials = yield* decodeGrant(grant);
  const interceptions = interceptionsFor(modelProviders, credentials, []);
  const url = new URL(`${environment[variables.baseUrl] ?? ""}${path}`);
  const target = interceptions.find(({ host }) => host === url.host);
  assert(target !== undefined, `no handler for ${url.host}`);
  const registration = yield* registrationOf(target);
  assert(registration.handler === "ProviderOutbound", `${url.host} is denied`);
  const sent: Array<readonly [string, string | null, string | null]> = [];
  const answer = yield* providerOutbound(
    registration.props,
    new Request(url, {
      headers: { authorization: `Bearer ${environment[variables.token] ?? ""}` },
    }),
    modelProviders,
  ).pipe(
    Effect.provideService(FetchHttpClient.Fetch, (input) => {
      const { url, headers } = new Request(input);
      sent.push([url, headers.get("x-api-key"), headers.get("authorization")]);
      return Promise.resolve(new Response("{}"));
    }),
  );
  assert.strictEqual(answer.status, 200);
  return {
    placeholder: environment[variables.token],
    denied: interceptions.flatMap(({ _tag, host }) => (_tag === "Denied" ? [host] : [])),
    sent,
  };
});

describe(
  "model lists of a Cloudflare Worker's preflight",
  { timeout: SANDBOX_TEST_TIMEOUT },
  () => {
    it.live("reaches each provider with the provider's own key, and nothing else", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
        yield* Executor.pipe(
          Effect.flatMap((cloudflare) => cloudflare.preflight(WORKER, [claude, codex], 1)),
          Effect.scoped,
          Effect.provide(both(worker)),
        );
        const [forClaude, forCodex] = worker.state.lists;
        assert(forClaude !== undefined && forCodex !== undefined);
        const anthropic = yield* listThroughHandlers(
          forClaude,
          { baseUrl: "ANTHROPIC_BASE_URL", token: "ANTHROPIC_API_KEY" },
          "/v1/models",
        );
        assert.deepStrictEqual(anthropic, {
          placeholder: "usine-placeholder",
          denied: [
            "github.com",
            "api.github.com",
            "openai.usine.internal",
            "google.usine.internal",
            "opencode-go.usine.internal",
          ],
          sent: [["https://api.anthropic.com/v1/models", "sk-ant-test-key", null]],
        });
        const openai = yield* listThroughHandlers(
          forCodex,
          { baseUrl: "USINE_CODEX_BASE_URL", token: "OPENAI_API_KEY" },
          "/models",
        );
        assert.deepStrictEqual(openai, {
          placeholder: "usine-placeholder",
          denied: [
            "github.com",
            "api.github.com",
            "anthropic.usine.internal",
            "google.usine.internal",
            "opencode-go.usine.internal",
          ],
          sent: [["https://api.openai.com/v1/models", null, "Bearer sk-openai-test-key"]],
        });
      }).pipe(Effect.scoped),
    );

    for (const failGrant of [false, true])
      it.live(
        `replaces the sandbox when the key can't be revoked after ${failGrant ? "a failed grant" : "a list"}`,
        () =>
          Effect.gen(function* () {
            const worker = yield* fakeWorker;
            worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
            worker.state.failRevoke = true;
            worker.state.failGrant = failGrant;
            const reached = reachedByChecks(worker);
            const report = yield* Executor.pipe(
              Effect.flatMap((cloudflare) => cloudflare.preflight(WORKER, [codex, claude], 1)),
              Effect.scoped,
              Effect.provide(both(worker)),
            );
            assert.deepStrictEqual(
              report.models.map(({ harness }) => String(harness)),
              failGrant ? [] : ["codex", "claude"],
            );
            assert.isTrue(
              reached.length > 1 && reached.every((providers) => providers.length === 0),
              "no check runs in a sandbox that can still have a key",
            );
            const sandbox = `/v1/sandboxes/${OWNER}.preflight`;
            assert.deepStrictEqual(
              worker.state.requests.filter(
                (line) => line === `PUT ${sandbox}` || line === `DELETE ${sandbox}`,
              ),
              [
                `DELETE ${sandbox}`,
                `PUT ${sandbox}`,
                `DELETE ${sandbox}`,
                `PUT ${sandbox}`,
                // The check that no key is left, and the preflight's own cleanup.
                `DELETE ${sandbox}`,
                `DELETE ${sandbox}`,
              ],
            );
            assert.strictEqual(worker.state.sandboxes.size, 0);
          }).pipe(Effect.scoped),
      );

    for (const survivor of ["harness", "child"] as const)
      it.live(`grants no key to a sandbox where a ${survivor} of another check still runs`, () =>
        Effect.gen(function* () {
          const worker = yield* fakeWorker;
          worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
          worker.state.survivor = survivor;
          const sandboxes = sandboxesOf(worker);
          const report = yield* Executor.pipe(
            Effect.flatMap((cloudflare) =>
              cloudflare.preflight(WORKER, [claude], 1, "pull", [codex]),
            ),
            Effect.scoped,
            Effect.provide(both(worker)),
          );
          assert.deepStrictEqual(
            report.models.map(({ harness }) => String(harness)),
            ["claude", "codex"],
          );
          assert.deepStrictEqual(
            [...sandboxes].flatMap(({ grants }) => grants),
            [
              { providers: ["anthropic"], running: [] },
              { providers: ["openai"], running: [] },
            ],
          );
          assert.strictEqual(worker.state.sandboxes.size, 0);
        }).pipe(Effect.scoped),
      );

    for (const [behavior, failRevoke] of [
      ["grants no key next to a process that a check without a list left", false],
      ["runs no check without a list in a sandbox that can still have a key", true],
    ] as const)
      it.live(behavior, () =>
        Effect.gen(function* () {
          const worker = yield* fakeWorker;
          worker.state.models = { claude: [claude.model], codex: ["gpt-5.6-sol"] };
          worker.state.failRevoke = failRevoke;
          const reached = reachedByChecks(worker);
          const sandboxes = sandboxesOf(worker);
          leaveChildOfClaudeCheck(worker);
          yield* Executor.pipe(
            Effect.flatMap((cloudflare) =>
              cloudflare.preflight(WORKER, [claude, ...otherClaudes, codex], 1),
            ),
            Effect.scoped,
            Effect.provide(both(worker)),
          );
          assert.deepStrictEqual(
            [...sandboxes].map(({ grants }) => grants),
            [
              // The child of Claude Code's own check gets only the key that Claude Code gets.
              [{ providers: ["anthropic"], running: ["child of claude --version"] }],
              // Both checks without a list.
              [],
              [{ providers: ["openai"], running: [] }],
            ],
          );
          assert.deepStrictEqual(
            reached,
            // Node.js and the harness, for each of the four brains.
            Array.from({ length: 8 }, () => []),
          );
        }).pipe(Effect.scoped),
      );

    it.live("doesn't reuse the sandbox that an earlier preflight couldn't destroy", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
        worker.state.survivor = "child";
        const sandboxes = sandboxesOf(worker);
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          worker.state.failDelete = true;
          yield* cloudflare.preflight(WORKER, [claude], 1);
          assert.strictEqual(worker.state.sandboxes.size, 1);
          const refused = yield* Effect.flip(cloudflare.preflight(WORKER, [codex], 1));
          assert.strictEqual(refused._tag, "ExecutorOperationError");
          worker.state.failDelete = false;
          yield* cloudflare.preflight(WORKER, [codex], 1);
        }).pipe(Effect.scoped, Effect.provide(both(worker)));
        assert.deepStrictEqual(
          [...sandboxes].flatMap(({ grants }) => grants),
          [
            { providers: ["anthropic"], running: [] },
            { providers: ["openai"], running: [] },
          ],
        );
      }).pipe(Effect.scoped),
    );

    it.live("runs one preflight of a Worker at a time, because they share a sandbox name", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
        const sandboxes = sandboxesOf(worker);
        const reports = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            Effect.forEach([claude, codex], (each) => cloudflare.preflight(WORKER, [each], 1), {
              concurrency: "unbounded",
            }),
          ),
          Effect.scoped,
          Effect.provide(both(worker)),
        );
        assert.deepStrictEqual(
          reports.map(({ models }) => models.map(({ harness }) => String(harness))),
          [["claude"], ["codex"]],
        );
        assert.deepStrictEqual(
          [...sandboxes].map(({ grants }) => grants.length),
          [1, 1],
        );
      }).pipe(Effect.scoped),
    );

    for (const decisions of [[], [claude]])
      it.live(
        `fails when a key can be left after the last list, with ${decisions.length} decision brains`,
        () =>
          Effect.gen(function* () {
            const worker = yield* fakeWorker;
            worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
            worker.state.failRevoke = true;
            worker.state.failDelete = true;
            const error = yield* Executor.pipe(
              Effect.flatMap((cloudflare) =>
                cloudflare.preflight(WORKER, [codex], 1, "pull", decisions),
              ),
              Effect.flip,
              Effect.scoped,
              Effect.provide(both(worker)),
            );
            assert(error._tag === "ExecutorOperationError");
            assert.deepStrictEqual(
              worker.state.lists.map(({ harness }) => harness),
              ["codex"],
            );
            assert(Option.isSome(error.progress));
            assert.deepStrictEqual(error.progress.value.passed, [codex]);
            assert.deepStrictEqual(error.progress.value.failed, Option.none());
            assert.deepStrictEqual(
              error.progress.value.models.map(({ harness }) => String(harness)),
              ["codex"],
            );
          }).pipe(Effect.scoped),
      );

    it.live("passes without the list of a decision brain whose sandbox can't be created", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
        worker.state.failRevoke = true;
        const { respond } = worker.state;
        worker.state.respond = (sandbox, words, stdin) => {
          worker.state.failCreate = true;
          return respond(sandbox, words, stdin);
        };
        const report = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            cloudflare.preflight(WORKER, [codex], 1, "pull", [claude]),
          ),
          Effect.scoped,
          Effect.provide(both(worker)),
        );
        assert.deepStrictEqual(
          report.models.map(({ harness }) => String(harness)),
          ["codex"],
        );
        const sandbox = `/v1/sandboxes/${OWNER}.preflight`;
        assert.deepStrictEqual(
          worker.state.requests.filter(
            (line) => line === `PUT ${sandbox}` || line === `DELETE ${sandbox}`,
          ),
          [
            `DELETE ${sandbox}`,
            `PUT ${sandbox}`,
            `DELETE ${sandbox}`,
            `PUT ${sandbox}`,
            // The preflight's own cleanup. The key was gone with the destroyed sandbox.
            `DELETE ${sandbox}`,
          ],
        );
      }).pipe(Effect.scoped),
    );

    it.live("fails when it can neither revoke a key nor replace the sandbox", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
        worker.state.failRevoke = true;
        worker.state.failDelete = true;
        const reached = reachedByChecks(worker);
        const error = yield* Executor.pipe(
          Effect.flatMap((cloudflare) => cloudflare.preflight(WORKER, [codex, claude], 1)),
          Effect.flip,
          Effect.scoped,
          Effect.provide(both(worker)),
        );
        assert.strictEqual(error._tag, "ExecutorOperationError");
        assert.isTrue(reached.every((providers) => providers.length === 0));
        assert.deepStrictEqual(
          worker.state.lists.map(({ harness }) => harness),
          ["codex"],
        );
      }).pipe(Effect.scoped),
    );

    it.live("lists the models of a decision brain without a primary brain", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { claude: ["opus"] };
        const { reachable, unreachable } = yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          // Pi can't run in a sandbox.
          const unreachable = yield* cloudflare.preflight(WORKER, [], 1, "pull", [pi]);
          assert.notInclude(worker.state.requests.join("\n"), "PUT", "it needs no sandbox");
          const reachable = yield* cloudflare.preflight(WORKER, [], 1, "pull", [claude]);
          return { reachable, unreachable };
        }).pipe(Effect.scoped, Effect.provide(executor(worker, mintingProvider())));
        assert.deepStrictEqual(unreachable.models, []);
        assert.deepStrictEqual(
          reachable.models.map(({ harness, provider, models }) => [harness, provider, ...models]),
          [["claude", "anthropic", "opus"]],
        );
        assert.include(worker.state.requests, `DELETE /v1/sandboxes/${OWNER}.preflight`);
        assert.strictEqual(worker.state.sandboxes.size, 0);
      }).pipe(Effect.scoped),
    );
  },
);
