import { HarnessPresentation } from "@usine/core/agent";
import { Effort, Harness } from "@usine/core/agent/brain";
import { PoolDescriptor } from "@usine/core/agent/pool";
import { ConfigurationEntityKind } from "@usine/core/configuration";
import { Field } from "@usine/core/display";
import { Stream } from "@usine/core/trigger";
import { WorkerKind } from "@usine/core/worker";
import { type Brand, Schema } from "effect";

/** A field of a CEL object type: its name, its type, and whether it can be `null` or absent. */
export const CelFieldView = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  nullable: Schema.Boolean,
});

/**
 * The types and root variables that a loop's CEL expressions on a stream are checked against.
 * Each type is declared before the types whose fields name it.
 */
export const CelEnvironmentView = Schema.Struct({
  types: Schema.Array(Schema.Struct({ name: Schema.String, fields: Schema.Array(CelFieldView) })),
  variables: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
});
export type CelEnvironmentView = typeof CelEnvironmentView.Type;

/** A stream that loops can listen to, as a client shows and edits a loop on it. */
export class StreamView extends Schema.Class<
  StreamView,
  Brand.Brand<"@usine/api/configuration/capabilities/StreamView">
>("StreamView")({
  /** The value of a loop's `trigger.on`. */
  name: Stream,
  label: Schema.NonEmptyString,
  /** Whether the stream's items are pull requests, which a loop's check run needs. */
  pullRequests: Schema.Boolean,
  /** Whether the stream's items carry labels, which a trigger's `label` and `without` select. */
  labels: Schema.Boolean,
  /** The settings that a loop's `trigger` takes on this stream besides `on`, `if`, and labels. */
  settings: Schema.Array(Field),
  /** The CEL environment of a loop's expressions on this stream. */
  environment: CelEnvironmentView,
}) {}

/** A model provider that a worker's API-key variables can name. */
export const KeyedProviderView = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
});
export type KeyedProviderView = typeof KeyedProviderView.Type;

/** What the configuration forms offer: the closed lists that a client draws its choices from. */
export class ConfigurationCapabilitiesView extends Schema.Class<
  ConfigurationCapabilitiesView,
  Brand.Brand<"@usine/api/configuration/capabilities/ConfigurationCapabilitiesView">
>("ConfigurationCapabilitiesView")({
  harnesses: Schema.Array(Harness),
  harnessDetails: Schema.Array(HarnessPresentation),
  /** The harnesses, in catalog order, that saving `settings.supervisor` admits. */
  supervisorHarnesses: Schema.Array(Harness),
  efforts: Schema.Array(Effort),
  pools: Schema.Array(PoolDescriptor),
  /** The entity kinds that have a form; every other kind is edited as text. */
  formKinds: Schema.Array(ConfigurationEntityKind),
  /** The streams that the loop parser accepts. */
  streams: Schema.Array(StreamView),
  /** The worker kinds that a worker's `kind` can name. */
  workerKinds: Schema.Array(WorkerKind),
  /** The providers that take an API key, in catalog order. */
  keyedProviders: Schema.Array(KeyedProviderView),
}) {}
