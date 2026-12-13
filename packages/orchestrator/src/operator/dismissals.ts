import type { LoadedInstance } from "@usine/config/instance";
import { requestActor } from "@usine/core/operator";
import {
  AttentionAcknowledgements,
  AttentionAcknowledgement,
  type AttentionKey,
} from "@usine/engine/attention";
import { DateTime, Effect } from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { attentionAudiences } from "./attention.ts";
import type { TargetErrors, WriteTargets } from "./operations/declarations.ts";
import { authorizeWrite } from "./operations/resolution.ts";

export const dismissalActions = <E extends TargetErrors>(
  targetsOf: (instance: LoadedInstance) => WriteTargets<E>,
) =>
  Effect.gen(function* () {
    const acknowledgements = yield* AttentionAcknowledgements;
    const instances = yield* CurrentInstance;

    const dismissNeed = Effect.fn("Operator.dismissNeed")(function* (key: AttentionKey) {
      const instance = yield* instances.get;
      yield* authorizeWrite(targetsOf(instance), "dismissNeed", key);
      yield* Effect.annotateCurrentSpan({ needId: key.id });

      yield* acknowledgements.dismiss(
        AttentionAcknowledgement.make({
          ...key,
          dismissedBy: yield* requestActor(instance.config.operator),
          dismissedAt: yield* DateTime.now,
        }),
        attentionAudiences(key),
      );
    });
    const undoDismissNeed = Effect.fn("Operator.undoDismissNeed")(function* (key: AttentionKey) {
      const instance = yield* instances.get;
      yield* authorizeWrite(targetsOf(instance), "undoDismissNeed", key);
      yield* Effect.annotateCurrentSpan({ needId: key.id });
      yield* acknowledgements.undo(key, attentionAudiences(key));
    });
    return { dismissNeed, undoDismissNeed } as const;
  });
