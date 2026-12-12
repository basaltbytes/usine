import { AttentionRevision } from "./attention.ts";
import { Data, Schema } from "effect";
import { ItemKey, ItemRef } from "./item.ts";
import { LoopName, OutcomeName } from "./loop.ts";
import { PluginName, StreamName } from "./plugin.ts";
import { CommitSha, RepositoryName } from "./repository.ts";
import { RunId } from "./run/id.ts";

export const factorySource = PluginName.make("usine");
export const runStream = StreamName.make("usine.run");
export const needStream = StreamName.make("usine.need");
export const isFactoryStream = (name: StreamName) => name === runStream || name === needStream;
export const FACTORY_EVENT_KINDS = ["run.closed", "need.opened", "need.closed"] as const;
export const FactoryEventKind = Schema.Literals(FACTORY_EVENT_KINDS);
export type FactoryEventKind = typeof FactoryEventKind.Type;
export const FactoryEventSequence = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("FactoryEventSequence"),
);
export type FactoryEventSequence = typeof FactoryEventSequence.Type;
export const FactoryEventCursor = Schema.Union([Schema.Literal(0), FactoryEventSequence]);
export type FactoryEventCursor = typeof FactoryEventCursor.Type;
export const FactoryDepth = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand("FactoryDepth"),
);
export type FactoryDepth = typeof FactoryDepth.Type;
export const NeedId = Schema.NonEmptyString.pipe(Schema.brand("NeedId"));
export type NeedId = typeof NeedId.Type;
export const NeedKind = Schema.NonEmptyString.pipe(Schema.brand("NeedKind"));
export type NeedKind = typeof NeedKind.Type;
export const ClosedRun = Schema.Struct({
  id: RunId,
  loop: LoopName,
  state: Schema.Literals(["Succeeded", "Failed", "HandedOff", "Canceled"]),
  outcome: Schema.OptionFromNullOr(OutcomeName),
  failure: Schema.OptionFromNullOr(Schema.String),
  attempts: Schema.Int,
  openedAt: Schema.DateTimeUtcFromString,
  closedAt: Schema.DateTimeUtcFromString,
  handoff: Schema.OptionFromNullOr(
    Schema.Struct({ fixRun: RunId, fixLoop: LoopName, head: CommitSha, reason: Schema.String }),
  ),
});
export type ClosedRun = typeof ClosedRun.Type;
export const RunClosed = Schema.Struct({
  run: ClosedRun,
  itemKey: ItemKey,
  subject: Schema.OptionFromNullOr(ItemRef),
  repository: RepositoryName,
});
export const NeedClosed = Schema.Struct({
  id: NeedId,
  revision: AttentionRevision,
  kind: NeedKind,
});
export const NeedSnapshot = Schema.Struct({
  ...NeedClosed.fields,
  need: Schema.JsonObject,
  run: Schema.OptionFromNullOr(RunId),
  subject: Schema.OptionFromNullOr(ItemRef),
});
export const NeedOpened = Schema.Struct({ ...NeedSnapshot.fields, itemKey: ItemKey });
const recorded = {
  sequence: FactoryEventSequence,
  recordedAt: Schema.DateTimeUtcFromString,
  depth: FactoryDepth.check(Schema.isGreaterThan(0)),
};
export const FactoryEventSchema = Schema.Union([
  Schema.TaggedStruct("RunClosed", { ...recorded, ...RunClosed.fields }),
  Schema.TaggedStruct("NeedOpened", { ...recorded, ...NeedOpened.fields }),
  Schema.TaggedStruct("NeedClosed", { ...recorded, ...NeedClosed.fields }),
]);
export type FactoryEvent = typeof FactoryEventSchema.Type;
export const FactoryEvent = Data.taggedEnum<FactoryEvent>();
