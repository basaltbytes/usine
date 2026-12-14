import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  commit,
  configurationDiff,
  configurationEntities,
} from "../../src/configuration/store.ts";
import { fixture, metadata, parser, zero } from "./support.ts";

it.effect("requires a separate revision to resume a new rule and checks its stream's CEL", () =>
  Effect.gen(function* () {
    const initial = yield* fixture;
    expect(initial.config.rules).toEqual([]);
    expect(initial.config.settings.supervisorEventTurnsPerDay).toEqual(Option.none());
    const base = yield* commit(
      parser,
      Configuration.empty,
      zero,
      configurationDiff([], configurationEntities(initial)),
      metadata,
    );
    const key = ConfigurationEntityKey.make({
      kind: "rule",
      identifier: ConfigurationEntityId.make("ready"),
    });
    const rule = {
      name: "ready",
      scope: { _tag: "Instance" },
      selector: { tags: ["app"] },
      trigger: { on: "pr", if: "item.number > 0" },
      instruction: "Summarize the review.",
    };
    const save = (after: typeof rule & { paused?: boolean }) =>
      commit(
        parser,
        base.configuration,
        base.revision.number,
        [ConfigurationChange.make({ key, before: Option.none(), after: Option.some(after) })],
        metadata,
      );
    yield* Effect.flip(save({ ...rule, paused: false }));
    yield* Effect.flip(save({ ...rule, trigger: { on: "pr", if: "unknown > 0" } }));
    const saved = yield* save(rule);
    const before = saved.revision.changes[0]?.after ?? Option.none();
    expect(Option.getOrNull(before)).toMatchObject({
      paused: true,
      max_cycles: 3,
      trigger: { on: "github.pr" },
    });
    const resumed = yield* commit(
      parser,
      saved.configuration,
      saved.revision.number,
      [ConfigurationChange.make({ key, before, after: Option.some({ ...rule, paused: false }) })],
      metadata,
    );
    expect(Option.getOrNull(resumed.configuration.instance)?.config.rules[0]?.paused).toBe(false);
  }),
);
