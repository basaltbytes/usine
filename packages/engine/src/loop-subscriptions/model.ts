import { LoopName } from "@usine/core/loop";
import { type Brand, Schema } from "effect";

/** When a Loop last became subscribed to its stream, with the trigger key it was subscribed with. */
export class LoopSubscription extends Schema.Class<
  LoopSubscription,
  Brand.Brand<"@usine/engine/loop-subscriptions/model/LoopSubscription">
>("@usine/engine/LoopSubscription")({
  loop: LoopName,
  /** The key of the Loop's trigger, which changes when the trigger changes. */
  key: Schema.String,
  /** When the Loop was created, its trigger key last changed, or it was last unpaused. */
  since: Schema.DateTimeUtc,
}) {}
