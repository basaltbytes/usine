import { HarnessPresentation } from "@usine/core/agent";
import { Harness } from "@usine/core/agent/brain";
import { PoolDescriptor } from "@usine/core/agent/pool";
import { ConfigurationEntityKind } from "@usine/core/configuration";
import { WorkerKind } from "@usine/core/worker";
import { type Brand, Schema } from "effect";
import { StreamView } from "./view.ts";

/** A model provider that a worker's API-key variables can name. */
export const KeyedProviderView = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
});
export type KeyedProviderView = typeof KeyedProviderView.Type;

/** What the configuration forms offer: the lists that a client draws its choices from. */
export class ConfigurationCapabilitiesView extends Schema.Class<
  ConfigurationCapabilitiesView,
  Brand.Brand<"@usine/api/configuration/capabilities/ConfigurationCapabilitiesView">
>("ConfigurationCapabilitiesView")({
  harnesses: Schema.Array(Harness),
  harnessDetails: Schema.Array(HarnessPresentation),
  /** The harnesses, in catalog order, that saving `settings.supervisor` admits. */
  supervisorHarnesses: Schema.Array(Harness),
  /** Efforts to suggest. An agent can have any other effort, which its harness interprets. */
  efforts: Schema.Array(Schema.String),
  pools: Schema.Array(PoolDescriptor),
  /** The entity kinds that have a form; every other kind is edited as text. */
  formKinds: Schema.Array(ConfigurationEntityKind),
  /** The streams that loops can listen to, in registration order. */
  streams: Schema.Array(StreamView),
  /** The worker kinds that a worker's `kind` can name. */
  workerKinds: Schema.Array(WorkerKind),
  /** The providers that take an API key, in catalog order. */
  keyedProviders: Schema.Array(KeyedProviderView),
}) {}
