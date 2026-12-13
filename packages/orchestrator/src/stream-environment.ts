import { isFactoryStream } from "@usine/core/factory-event";
import { Schema } from "effect";
import { loopEnvironment } from "@usine/config/payload-slices";
import { StreamCatalog } from "@usine/config/stream";
import type { StreamName } from "@usine/core/plugin";
import { Effect, Option } from "effect";

/**
 * Returns the CEL environment of a loop's expressions on `stream`: the descriptor's environment
 * and the core's `repo`. Dies for a stream that isn't registered: the parser quarantines a loop on
 * such a stream, so no loaded loop names one.
 */
export const streamEnvironment = Effect.fn("StreamCatalog.environment")(function* (
  stream: StreamName,
) {
  const catalog = yield* StreamCatalog;
  const descriptor = catalog.get(stream);
  if (Option.isNone(descriptor))
    return yield* Effect.die(`A loaded loop listens to ${stream}, which isn't a registered stream`);
  return loopEnvironment(descriptor.value.environment);
});

/** Factory streams expose their event fields as root variables. */
export const streamValues = (stream: StreamName, payload: Schema.Json): Schema.JsonObject =>
  isFactoryStream(stream) && Schema.is(Schema.JsonObject)(payload) ? payload : { item: payload };
