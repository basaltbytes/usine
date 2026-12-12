import type { FactoryEventKind } from "@usine/core/factory-event";
import {
  Message,
  MessageCode,
  type MessageEntry,
  MessageTemplate,
  renderMessage,
} from "@usine/core/message";
import type { HostServiceName } from "@usine/core/plugin";
import { Effect, Option, Schema } from "effect";

const entry = <Data>(
  code: string,
  data: Schema.Codec<Data, Schema.JsonObject>,
  template: string,
): MessageEntry<Data> => ({
  code: MessageCode.make(code),
  data,
  title: Option.none(),
  template: MessageTemplate.make(template),
});

const NoData = Schema.Struct({});

/** What installing a plugin means, which the plugins view shows above the plugins. */
export const pluginTrust = entry(
  "plugin.trust",
  NoData,
  "Plugin code runs in the server process with the same authority as usine: it can read every environment variable and file of the instance and reach any host. Install a plugin only when you trust its author as much as usine.",
);

/** What an agent needs to run one of a plugin's operations, which the view shows above them. */
export const pluginAgentOperations = entry(
  "plugin.agent_operations",
  NoData,
  "An agent can run one of these only when its token lists it.",
);

/** Why a plugin that the server didn't load has no preflight to run. */
export const pluginNotLoaded = entry(
  "plugin.preflight_not_loaded",
  Schema.Struct({ plugin: Schema.String }),
  "The {plugin} plugin isn't loaded, so it has no preflight to run.",
);

/** The default sentence of an optional host service that has none of its own. */
const usesService = entry(
  "plugin.uses_service",
  Schema.Struct({ service: Schema.String }),
  "Uses this instance's {service} service.",
);

/** The sentence of each optional host service that the server lends, by name. */
const serviceSentences: ReadonlyMap<string, MessageEntry<object>> = new Map([
  ["github", entry("plugin.uses_github", NoData, "Uses this instance's GitHub identity.")],
]);

/**
 * The sentence of each kind of the factory's events, which a plugin receives when its manifest
 * lists the kind in `factoryEvents`. A new kind doesn't type-check until it has its sentence.
 */
const factoryEventSentences = {
  "run.closed": entry(
    "plugin.run_closed",
    NoData,
    "Receives the end of every run of this instance.",
  ),
  "need.opened": entry("plugin.need_opened", NoData, "Receives every need of this instance."),
  "need.closed": entry(
    "plugin.need_closed",
    NoData,
    "Receives a notification when any need of this instance closes.",
  ),
} satisfies { readonly [K in FactoryEventKind]: MessageEntry<object> };

/** Builds the sentence of `entry`, whose data is `data`. A core entry that doesn't render dies. */
export const sentence = <Data>(entry: MessageEntry<Data>, data: Schema.JsonObject) =>
  renderMessage(entry, data).pipe(
    Effect.map(({ message }) => Message.make({ code: entry.code, data, message })),
    Effect.orDie,
  );

/** The sentence of what the optional host service `service` gives a plugin that lists it. */
export const usesSentence = (service: HostServiceName) =>
  Option.match(Option.fromUndefinedOr(serviceSentences.get(service)), {
    onNone: () => sentence(usesService, { service }),
    onSome: (known) => sentence(known, {}),
  });

/** The sentence of what receiving the factory's events of kind `event` gives a plugin. */
export const factoryEventSentence = (event: FactoryEventKind) =>
  sentence(factoryEventSentences[event], {});
