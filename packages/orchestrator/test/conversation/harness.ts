import { catalog, HarnessCatalog, supervisor, supervisorAgent } from "@usine/agents/harness";
import type { NativeSession, Start } from "@usine/agents/harness/contract";
import { Harnesses } from "@usine/agents/harness/registry";
import type { HarnessRuntime } from "@usine/agents/harness/node";
import { ExecShell } from "@usine/agents/child-host";
import {
  runSupervisorTurn,
  SupervisorSeat,
  type SupervisorPlacementService,
} from "@usine/agents/supervisor";
import { WorkerName } from "@usine/core/worker";
import { WorkingDirectory, SessionResult } from "@usine/agents/runtime";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  type AgentSessionEvent,
  HarnessSession,
  HarnessSessionId,
  RoleSession,
  SessionStarted,
  SessionTokensUpdated,
  TextOutput,
  TokenCount,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Deferred, Effect, Logger, Option, Ref, Schema, Stream } from "effect";

const container = { runtime: "docker", name: "test-container" };
export const seat = SupervisorSeat.make({
  host: Object.assign(
    ExecShell.make({
      destination: "test-container",
      container,
      transport: { run: () => Effect.die("The scripted harness runs no command") },
    }),
    { container },
  ),
  worker: WorkerName.make("orchestrator"),
  cwd: WorkingDirectory.make("/conversation"),
  environment: {},
  credential: "gateway",
  restored: true,
});

export const available: SupervisorPlacementService = {
  kind: "container",
  tools: "read",
  refusal: () => Option.none(),
  unavailable: Effect.succeedNone,
  changes: Stream.succeed(Option.none()),
  checked: Effect.succeedNone,
  recheck: Effect.succeedNone,
  brainUnavailable: () => Effect.succeedNone,
  open: () => Effect.succeed(seat),
  run: runSupervisorTurn,
  save: () => Effect.void,
};

export const brain = BrainSpec.make({
  harness: Harness.make("claude"),
  model: ModelId.make("claude-sonnet-5-5"),
  effort: Effort.make("low"),
});

/**
 * One scripted turn: its events, its answer, and a gate that holds the answer until opened. A
 * turn that `dies` dies once its gate opens instead of answering, and one that `echoes` answers
 * with the prompt that opened its session.
 */
export interface Script {
  readonly events: ReadonlyArray<string>;
  readonly answer: string;
  readonly tokens: number;
  readonly gate: Option.Option<Deferred.Deferred<void>>;
  readonly dies: boolean;
  readonly echoes?: boolean;
}

/** Dies as a Codex session did on an operator tool whose input schema held `undefined`. */
const notJson = Schema.decodeUnknownEffect(Schema.Json)({ required: undefined }).pipe(
  Effect.orDie,
  Effect.asVoid,
);

/**
 * A Claude Code runtime whose sessions play `scripts` in order. Each session reports its saved
 * conversation, its texts, and its usage, then answers once its gate opens. `starts` collects how
 * each session started.
 */
export const scriptedHarness = (scripts: Array<Script>, starts: Array<Start>) => {
  const runtime: HarnessRuntime = {
    id: brain.harness,
    open: (spec, start) =>
      Effect.sync((): NativeSession => {
        starts.push(start);
        const script = scripts.shift();
        if (script === undefined) throw new Error("No scripted turn is left");
        const session = RoleSession.make({
          id: spec.session.id,
          role: supervisor.name,
          agent: supervisorAgent,
          brain,
        });
        const events: ReadonlyArray<AgentSessionEvent> = [
          SessionStarted.make({
            session,
            harnessSession: Option.some(
              HarnessSession.make({
                id: HarnessSessionId.make("saved-conversation"),
                cwd: "/conversation",
              }),
            ),
          }),
          ...script.events.map((text) => TextOutput.make({ session, text })),
          SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(script.tokens) }),
        ];
        return {
          running: {
            session,
            events: Stream.fromIterable(events),
            result: Option.match(script.gate, {
              onNone: () => Effect.void,
              onSome: Deferred.await,
            }).pipe(
              Effect.andThen(script.dies ? notJson : Effect.void),
              Effect.as(
                SessionResult.make({
                  message:
                    script.echoes === true && start._tag === "StartPrompt"
                      ? start.text
                      : script.answer,
                }),
              ),
            ),
            steer: () => Effect.void,
            interrupt: Effect.void,
            intervene: () =>
              Effect.succeed(AttemptChannel.InterventionState.make({ held: false, paused: false })),
          },
          active: false,
          recover: () => Effect.void,
        };
      }),
    complete: () => Effect.die("The supervisor turn calls only open"),
    stop: () => Effect.die("The supervisor turn calls only open"),
    preflight: () => Effect.die("The supervisor turn calls only open"),
  };
  return Harnesses.layerFrom(
    HarnessCatalog.make({
      descriptors: catalog.descriptors.filter(({ id }) => id === brain.harness),
    }),
    [runtime],
  );
};

export const script = (answer: string, gate = Option.none<Deferred.Deferred<void>>()): Script => ({
  events: [`Working on: ${answer}`],
  answer,
  tokens: answer.length * 10,
  gate,
  dies: false,
});

const EarlierLine = Schema.fromJsonString(
  Schema.Struct({
    role: Schema.String,
    author: Schema.optionalKey(Schema.String),
    text: Schema.String,
    attachments: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  }),
);

/** The messages in the earlier part of `prompt`, oldest first. */
export const earlierOf = (prompt: string) => {
  const lines = prompt.split("\n");
  return Effect.forEach(
    lines.slice(
      lines.indexOf("<usine-earlier-messages>") + 1,
      lines.indexOf("</usine-earlier-messages>"),
    ),
    (line) => Schema.decodeEffect(EarlierLine)(line),
  );
};

/** A placement whose saved session is missing at the turn numbered `lost`. */
export const losingSession = (lost: number) =>
  Effect.gen(function* () {
    const opened = yield* Ref.make(0);
    return {
      ...available,
      open: () =>
        Ref.updateAndGet(opened, (count) => count + 1).pipe(
          Effect.map((count) => SupervisorSeat.make({ ...seat, restored: count !== lost })),
        ),
    } satisfies SupervisorPlacementService;
  });

/** Collects what the service logs for each message it queues. */
export const queueLog = () => {
  const entries: Array<unknown> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Info" && Array.isArray(message) && message[0] === "Queued supervisor message")
      entries.push(message[1]);
  });
  return { entries, logger };
};
