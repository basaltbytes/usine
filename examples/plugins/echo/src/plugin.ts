import { definePlugin, PluginName, StreamName } from "@usine/plugin";
import { FactoryEventListener, FactoryEventSequence } from "@usine/plugin/factory-events";
import {
  CursorKey,
  PluginCursors,
  PluginSecrets,
  PluginSettings,
  SecretId,
} from "@usine/plugin/host";
import { type MessageDeclaration, MessageCode, MessageTemplate } from "@usine/plugin/message";
import { type OperationCall, OperationName, Operations } from "@usine/plugin/operation";
import { type PluginPreflight, preflight } from "@usine/plugin/preflight";
import {
  type ItemKey,
  ItemRef,
  sourceItemKey,
  type SourceContext,
  Sources,
} from "@usine/plugin/source";
import {
  Environment,
  ObjectField,
  ObjectType,
  type StreamDescriptor,
  TypeReference,
  Variable,
} from "@usine/plugin/stream";
import {
  DeliveryRefused,
  type WebhookDeclaration,
  type WebhookDelivery,
} from "@usine/plugin/webhook";
import { Context, DateTime, Effect, Layer, Option, Queue, Ref, Schema } from "effect";

/** The plugin's settings, written under `plugins.echo` in `usine.yaml`. */
export const EchoSettings = Schema.Struct({
  /** The text that every ping carries as `item.ping.greeting`; `hello` by default. */
  greeting: Schema.NonEmptyString.pipe(Schema.withDecodingDefaultKey(Effect.succeed("hello"))),
});

export type EchoSettings = typeof EchoSettings.Type;

/** The secret that signs each delivery to `/webhooks/echo`. */
export const webhookSecret = SecretId.make("webhook_secret");

const echo = PluginName.make("echo");

export const pingStreamName = StreamName.make("echo.ping");

export const pingNow = OperationName.make("echo.ping_now");

const codes = {
  pingNow: MessageCode.make("echo.ping_now"),
  pinged: MessageCode.make("echo.pinged"),
  secretUnset: MessageCode.make("echo.webhook_secret_unset"),
};

/** The data of a message without arguments: an object with no key. */
const noData = Schema.Record(Schema.String, Schema.Never);

const messages: ReadonlyArray<MessageDeclaration> = [
  {
    code: codes.pingNow,
    data: noData,
    template: MessageTemplate.make("Ping now"),
    title: Option.none(),
  },
  {
    code: codes.pinged,
    data: Schema.Struct({ ping: Schema.String }),
    template: MessageTemplate.make("Queued the ping {ping} for the loops on echo.ping."),
    title: Option.none(),
  },
  {
    code: codes.secretUnset,
    data: noData,
    template: MessageTemplate.make(
      "Set the variable that plugins.echo.secrets.webhook_secret names. usine verifies each delivery to /webhooks/echo with it.",
    ),
    title: Option.some(MessageTemplate.make("The echo webhook secret isn't set")),
  },
];

const stringField = (name: string) =>
  ObjectField.make({ name, type: TypeReference.make("string") });

/** One event of `echo.ping`: `item.ping` in a loop's `if` and prompt. */
export const pingStream: StreamDescriptor = {
  name: pingStreamName,
  label: "ping",
  settings: Schema.Struct({}),
  settingFields: [],
  environment: Environment.make({
    types: [
      ObjectType.make({
        name: "Ping",
        fields: ["id", "greeting", "message", "origin", "at"].map(stringField),
      }),
      ObjectType.make({
        name: "EchoPayload",
        fields: [ObjectField.make({ name: "ping", type: TypeReference.make("Ping") })],
      }),
    ],
    variables: [Variable.make({ name: "item", type: TypeReference.make("EchoPayload") })],
  }),
  condition: "required",
  subject: "none",
  repository: "source",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: [],
};

/** A ping waiting for the source, and the payload of its observation. */
interface Ping {
  readonly id: string;
  readonly greeting: string;
  readonly message: string;
  /** What sent it: a webhook delivery or an operation call. */
  readonly origin: "webhook" | "operation";
  readonly at: string;
}

/** The pings that deliveries and operations queue, and that the source observes. */
class Pings extends Context.Service<
  Pings,
  {
    readonly queue: Queue.Dequeue<Ping>;
    readonly send: (origin: Ping["origin"], message: string) => Effect.Effect<Ping>;
  }
>()("usine-plugin-echo/Pings") {
  // Holds the latest 64 pings until the source takes them, and drops the oldest beyond.
  static readonly layer = Layer.effect(
    Pings,
    Effect.gen(function* () {
      const { greeting } = yield* PluginSettings<EchoSettings>();
      const queue = yield* Queue.sliding<Ping>(64);
      const sequence = yield* Ref.make(0);
      const send = Effect.fn("EchoPings.send")(function* (origin: Ping["origin"], message: string) {
        const now = yield* DateTime.now;
        const number = yield* Ref.updateAndGet(sequence, (value) => value + 1);
        const ping: Ping = {
          id: `${DateTime.toEpochMillis(now)}-${number}`,
          greeting,
          message,
          origin,
          at: DateTime.formatIso(now),
        };
        yield* Queue.offer(queue, ping);
        yield* Effect.logInfo("Queued a ping", { ping: ping.id, origin });
        return ping;
      });
      return { queue, send };
    }),
  );
}

/**
 * Hands `ping` to the core once for each repository that a loop on `echo.ping` selects. A
 * repository whose observation fails doesn't keep the others from theirs.
 */
const observe = Effect.fn("EchoSource.observe")(function* (context: SourceContext, ping: Ping) {
  yield* Effect.annotateCurrentSpan({ ping: ping.id, origin: ping.origin });
  const { loops } = yield* context.subscriptions;
  const repositories = new Set(
    loops.filter(({ stream }) => stream === pingStreamName).flatMap((loop) => loop.repositories),
  );
  if (repositories.size === 0) {
    yield* Effect.logInfo("No loop on echo.ping; the ping is dropped", { ping: ping.id });
    return;
  }
  const item = sourceItemKey(echo, [ping.id]);
  for (const repository of repositories) {
    yield* Effect.gen(function* () {
      const result = yield* context.intake.observe({
        stream: pingStreamName,
        repository: Option.some(repository),
        ordinal: 0,
        settledAt: Option.none(),
        item,
        cycleGeneration: yield* context.intake.generation(item),
        payload: { ping: { ...ping } },
        changedAt: Option.none(),
        fingerprint: [repository, ping.id],
        revision: Option.none(),
        loops: Option.none(),
        revokeScope: "all",
      });
      yield* Effect.logInfo("Observed a ping", {
        ping: ping.id,
        repository,
        submissions: result.submissions.length,
        failures: result.failures.length,
      });
    }).pipe(
      Effect.catchTag("PluginError", (error) =>
        Effect.logWarning("Could not observe a ping", {
          ping: ping.id,
          repository,
          message: error.message,
        }),
      ),
    );
  }
});

const DeliveryBody = Schema.fromJsonString(
  Schema.Struct({ message: Schema.optionalKey(Schema.String) }),
);

/** The source: it observes each queued ping, and queues one for each verified delivery. */
const echoSource = Layer.effect(
  Sources,
  Effect.gen(function* () {
    const pings = yield* Pings;
    const delivered = Effect.fn("EchoSource.delivered")(function* (delivery: WebhookDelivery) {
      const text = new TextDecoder().decode(delivery.body);
      const body =
        text.trim() === ""
          ? {}
          : yield* Schema.decodeUnknownEffect(DeliveryBody)(text).pipe(
              Effect.mapError(() =>
                DeliveryRefused.make({
                  message: 'Expected an empty body or a JSON object such as {"message": "hi"}',
                }),
              ),
            );
      yield* pings.send("webhook", body.message ?? "");
    });
    return {
      source: Option.some({
        describe: (key: ItemKey) =>
          ItemRef.make({
            key,
            source: echo,
            stream: pingStreamName,
            label: "Echo ping",
            url: Option.none(),
          }),
        streams: [pingStreamName],
        run: (context: SourceContext) =>
          Queue.take(pings.queue).pipe(
            Effect.flatMap((ping) =>
              observe(context, ping).pipe(
                Effect.catchTag("PluginError", (error) =>
                  Effect.logWarning("Could not read the loops on echo.ping; the ping is dropped", {
                    ping: ping.id,
                    message: error.message,
                  }),
                ),
              ),
            ),
            Effect.forever,
          ),
        current: Option.none(),
        labels: Option.none(),
        approval: Option.none(),
        // A ping is observed once; there is nothing to read again.
        refresh: () => Effect.void,
        delivered: Option.some(delivered),
      }),
    };
  }),
);

/** The handler of `echo.ping_now`, which queues one ping. */
const echoOperations = Layer.effect(
  Operations,
  Effect.gen(function* () {
    const pings = yield* Pings;
    const run = (call: OperationCall) =>
      pings
        .send("operation", `Sent by ${call.caller.login}`)
        .pipe(Effect.map((ping) => ({ code: codes.pinged, data: { ping: ping.id } })));
    return { handlers: new Map([[pingNow, { run }]]) };
  }),
);

const secretUnset: PluginPreflight = {
  _tag: "Failed",
  findings: [{ code: codes.secretUnset, data: {} }],
};

/** `Failed` while the webhook secret has no value, since no delivery can be verified. */
const echoPreflight = Layer.unwrap(
  Effect.gen(function* () {
    const secrets = yield* PluginSecrets;
    return preflight(
      secrets.get(webhookSecret).pipe(
        // The secret is declared, so reading it fails only on a defect of the host.
        Effect.orDie,
        Effect.map((value): PluginPreflight =>
          Option.isSome(value) ? { _tag: "Passed" } : secretUnset,
        ),
      ),
    );
  }),
);

/** The webhook signs the raw body with HMAC-SHA256, as `sha256=<hex>` in `x-echo-signature`. */
const echoWebhook: WebhookDeclaration = {
  signature: {
    scheme: "hmac-sha256",
    header: "x-echo-signature",
    prefix: Option.some("sha256="),
    secret: webhookSecret,
  },
  maxBody: 64 * 1024,
};

const listener = Layer.effect(
  FactoryEventListener,
  Effect.gen(function* () {
    const cursors = yield* PluginCursors;
    const key = CursorKey.make("closed-runs");
    const counter = Schema.Struct({ sequence: FactoryEventSequence, count: Schema.Int });
    return {
      handle: Effect.fn("Echo.countClosedRuns")(function* (event) {
        if (event._tag !== "RunClosed") return;
        const previous = yield* cursors.read(key, counter);
        if (Option.exists(previous, (value) => value.sequence >= event.sequence)) return;
        const count = (Option.getOrUndefined(previous)?.count ?? 0) + 1;
        yield* cursors.write(key, counter, { sequence: event.sequence, count });
        yield* Effect.logInfo("Counted a closed run", { count, sequence: event.sequence });
      }),
    };
  }),
);

/** The `echo` plugin. */
export const echoPlugin = definePlugin({
  name: echo,
  settings: EchoSettings,
  secrets: [
    {
      id: webhookSecret,
      description: "Signs each delivery to /webhooks/echo with HMAC-SHA256",
      required: true,
    },
  ],
  egress: [],
  uses: [],
  streams: [pingStream],
  factoryEvents: ["run.closed"],
  messages,
  webhook: Option.some(echoWebhook),
  operations: [
    {
      name: pingNow,
      label: codes.pingNow,
      parameters: Schema.Struct({}),
      permission: "operate",
      scope: "instance",
      confirm: false,
    },
  ],
  checkSettings: Option.none(),
  layer: Layer.mergeAll(echoSource, echoOperations, echoPreflight, listener).pipe(
    Layer.provide(Pings.layer),
  ),
});

export default echoPlugin;
