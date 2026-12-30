import { CodeHost } from "@usine/executor";
import { resolveWorkRepository } from "../../../trigger-submission.ts";
import { workContext } from "../../../credentials.ts";
import { LoopName } from "@usine/core/loop";
import { ConfigFileError, InstancePath } from "@usine/config/file";
import {
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationInvalid,
  ConfigurationStore,
  ConfigurationStoreError,
  configurationEntities,
  quarantinedStoredLoops,
  validateConfiguration,
  resolveConfigurationEntityKey,
  qualifyLoopValue,
} from "@usine/config/configuration";
import { referenceIndex } from "@usine/config/instance";
import { evaluateLoopPriority, PriorityValue, loopPath } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { matchesLoop } from "@usine/config/project";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { Array as Arr, Effect, Option, Result } from "effect";
import { projectedItem } from "../../../board/items.ts";
import { evaluateTriggerOnEach } from "../../../plugins/intake/evaluation.ts";
import { ConfigurationNotFound } from "../../errors.ts";
import {
  LoopCheck,
  LoopDraft,
  LoopPreview,
  LoopPreviewItem,
  LoopPreviewRequest,
} from "@usine/api/configuration";
import { StreamCatalog } from "@usine/config/stream";
import { streamEnvironment } from "../../../stream-environment.ts";

export const configurationLoopOperations = Effect.gen(function* () {
  const store = yield* ConfigurationStore;
  const parser = yield* ConfigParser;
  const items = yield* ItemProjectionReader;
  const expressions = yield* ExpressionEngine;
  const streams = yield* StreamCatalog;
  const codeHost = yield* CodeHost;

  const candidate = (input: LoopPreviewRequest) =>
    Effect.gen(function* () {
      const requested = ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make(input.name),
      });
      const snapshot = yield* store.read;
      const entities = Option.match(snapshot.instance, {
        onNone: () => [],
        onSome: configurationEntities,
      });
      const resolved = resolveConfigurationEntityKey(entities, requested);
      if (Option.isNone(resolved))
        return yield* ConfigurationNotFound.make({
          message: "Loop is ambiguous. Use project/loop.",
        });
      const key = resolved.value;
      const quarantined = Option.match(snapshot.instance, {
        onNone: () => [],
        onSome: quarantinedStoredLoops,
      });
      const instance = yield* validateConfiguration(
        parser,
        [
          ...entities.filter((entity) => entity.key.key !== key.key),
          ConfigurationEntity.make({ key, value: qualifyLoopValue(key, input.value) }),
        ],
        quarantined.flatMap(({ entity }) => (entity.key.key === key.key ? [] : [entity])),
      );
      const loop = instance.loops.find((loop) => loop.name === LoopName.make(key.identifier));
      if (loop === undefined)
        return yield* ConfigurationNotFound.make({
          message: "Loop was not found in the checked configuration.",
        });
      return { instance, loop };
    });

  const check = Effect.fn("ConfigurationEditor.checkLoop")(function* (input: LoopDraft) {
    yield* Effect.annotateCurrentSpan({ loop: input.name });
    const snapshot = yield* store.read;
    const entities = Option.match(snapshot.instance, {
      onNone: () => [],
      onSome: configurationEntities,
    });
    const resolved = resolveConfigurationEntityKey(
      entities,
      ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make(input.name),
      }),
    );
    if (Option.isNone(resolved))
      return yield* ConfigurationNotFound.make({ message: "Loop is ambiguous. Use project/loop." });
    const key = resolved.value;
    const errors = yield* parser
      .checkLoopDraft(
        loopPath(LoopName.make(key.identifier)),
        input.text === undefined
          ? { value: qualifyLoopValue(key, input.value) }
          : { text: input.text },
        Option.map(snapshot.instance, (instance) =>
          referenceIndex(instance.config, instance.agents),
        ),
      )
      .pipe(
        Effect.map(({ problems }) => problems),
        Effect.catchTag("ConfigFileError", (error) => Effect.succeed([error])),
      );
    const problems = errors.flatMap(
      (problem) => problem.details ?? [{ path: [], message: problem.message }],
    );
    yield* Effect.logDebug("Checked loop draft without saving", {
      loop: input.name,
      problems: problems.length,
    });
    return LoopCheck.make({ problems });
  });

  const preview = Effect.fn("ConfigurationEditor.previewLoop")(
    function* (input: LoopPreviewRequest) {
      yield* Effect.annotateCurrentSpan({ loop: input.name });
      const { instance, loop } = yield* candidate(input);
      const matched: Array<LoopPreviewItem> = [];
      const failures: Array<LoopPreview["failures"][number]> = [];
      const repositoriesWithoutItems: Array<LoopPreview["repositoriesWithoutItems"][number]> = [];
      let selected: LoopPreview["prompt"] = null;
      let total = 0;
      if (Option.exists(streams.get(loop.trigger.on), ({ subject }) => subject === "item")) {
        const environment = yield* streamEnvironment(loop.trigger.on);
        for (const repository of instance.config.repos.filter((repo) =>
          matchesLoop(instance.config, loop, repo),
        )) {
          const stored = yield* items.list(repository.name, { limit: Number.MAX_SAFE_INTEGER });
          const candidates = stored.filter(
            (item) => item.stream === loop.trigger.on && Option.isNone(item.goneAt),
          );
          if (candidates.length === 0) repositoriesWithoutItems.push(repository.name);
          const evaluated = yield* evaluateTriggerOnEach(
            loop,
            repository,
            candidates.map(({ payload }) => payload),
          ).pipe(
            Effect.mapError((error) =>
              ConfigurationInvalid.make({
                problems: [
                  ConfigFileError.make({
                    file: InstancePath.make(`loops/${loop.name}.md`),
                    stage: "expression",
                    expression: Option.some(error.source),
                    message: error.message,
                  }),
                ],
              }),
            ),
          );
          for (const [item, result] of Arr.zip(candidates, evaluated)) {
            if (Result.isFailure(result)) {
              failures.push({ itemKey: item.itemKey, message: result.failure.message });
              continue;
            }
            if (!result.success) continue;
            const resolved = yield* Effect.result(
              resolveWorkRepository(expressions, instance.config, loop, repository, item.payload),
            );
            if (Result.isFailure(resolved)) {
              failures.push({ itemKey: item.itemKey, message: resolved.failure.message });
              continue;
            }
            const repo = yield* workContext(resolved.success);
            total += 1;
            const priority = yield* evaluateLoopPriority(expressions, loop, environment, {
              repo,
              item: item.payload,
            }).pipe(
              Effect.catch((error) => {
                failures.push({
                  itemKey: item.itemKey,
                  message: `Priority evaluation failed; using zero: ${error.message}`,
                });
                return Effect.succeed(PriorityValue.make(0));
              }),
            );
            const projected = yield* projectedItem(repository.name, item).pipe(Effect.result);
            if (Result.isSuccess(projected) && matched.length < 20)
              matched.push(
                LoopPreviewItem.make({
                  ...projected.success,
                  repository: repository.name,
                  priority,
                }),
              );
            else if (Result.isFailure(projected))
              failures.push({ itemKey: item.itemKey, message: projected.failure.message });
            if ((input.itemKey === undefined && total === 1) || input.itemKey === item.itemKey) {
              const rendered = yield* parser
                .renderPrompt(loop, { repo, item: item.payload })
                .pipe(Effect.result);
              if (Result.isSuccess(rendered))
                selected = { itemKey: item.itemKey, text: rendered.success };
              else failures.push({ itemKey: item.itemKey, message: rendered.failure.message });
            }
          }
        }
      }
      if (
        input.itemKey !== undefined &&
        selected === null &&
        !failures.some((failure) => failure.itemKey === input.itemKey)
      )
        return yield* ConfigurationNotFound.make({
          message: "The selected item no longer matches this loop.",
        });
      for (const failure of failures)
        yield* Effect.logWarning("Could not preview a stored item", {
          loop: loop.name,
          ...failure,
        });
      yield* Effect.logInfo("Previewed loop without saving or opening runs", {
        loop: loop.name,
        total,
        failures: failures.length,
        repositoriesWithoutItems: repositoriesWithoutItems.length,
      });
      return LoopPreview.make({
        items: matched,
        total,
        prompt: selected,
        failures,
        repositoriesWithoutItems,
        stream: loop.trigger.on,
      });
    },
    Effect.provideService(ExpressionEngine, expressions),
    Effect.provideService(StreamCatalog, streams),
    Effect.provideService(CodeHost, codeHost),
    Effect.catchTag("EnginePersistenceError", (cause) =>
      Effect.fail(ConfigurationStoreError.make({ operation: "preview loop", cause })),
    ),
  );
  return { checkLoop: check, previewLoop: preview };
});
