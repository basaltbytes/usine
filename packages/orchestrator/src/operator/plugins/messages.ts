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
  "Plugins run in the server process with full access to instance files, environment variables, and network. Only install trusted plugins.",
);

/** What an agent needs to run one of a plugin's operations, which the view shows above them. */
export const pluginAgentOperations = entry(
  "plugin.agent_operations",
  NoData,
  "Agents can only call operations explicitly listed on their token.",
);

/** Why a plugin that the server didn't load has no preflight to run. */
export const pluginNotLoaded = entry(
  "plugin.preflight_not_loaded",
  Schema.Struct({ plugin: Schema.String }),
  "Plugin {plugin} is not loaded.",
);

/** The default sentence of an optional host service that has none of its own. */
const usesService = entry(
  "plugin.uses_service",
  Schema.Struct({ service: Schema.String }),
  "Uses the {service} service.",
);

/** The sentence of each optional host service that the server lends, by name. */
const serviceSentences: ReadonlyMap<string, MessageEntry<object>> = new Map([
  ["github", entry("plugin.uses_github", NoData, "Uses the instance GitHub identity.")],
]);

/**
 * The sentence of each kind of the factory's events, which a plugin receives when its manifest
 * lists the kind in `factoryEvents`. A new kind doesn't type-check until it has its sentence.
 */
const factoryEventSentences = {
  "run.closed": entry("plugin.run_closed", NoData, "Notified when runs close."),
  "need.opened": entry("plugin.need_opened", NoData, "Notified when attention items open."),
  "need.closed": entry("plugin.need_closed", NoData, "Notified when attention items close."),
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
