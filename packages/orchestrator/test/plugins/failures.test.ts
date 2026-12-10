import { assert, describe, it } from "@effect/vitest";
import { PluginName, SourceFailure } from "@usine/core/plugin";
import { SourceFailureReport } from "@usine/plugin/host";
import { Effect, Option } from "effect";
import { pluginFailures } from "../../src/plugins/host/host.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { repository, testPlugin, unreachableMessage } from "./support.ts";

const plugin = testPlugin("test", {
  messages: [
    unreachableMessage("test.unreachable"),
    { ...unreachableMessage("test.untitled"), title: Option.none() },
  ],
});

const report = (
  code: string,
  data: Record<string, string | number> = { host: "pager.example", attempts: 3 },
) =>
  SourceFailureReport.make({
    key: `reach:${code}`,
    code,
    data,
    severity: "warning",
    repository: Option.some(repository),
    loop: Option.none(),
    repairs: [],
    cause: Option.none(),
  });

const current = SourceFailures.use(({ current }) => current);

describe("PluginFailures", () => {
  it.effect("stores a declared code with the title and sentence built from its templates", () =>
    Effect.gen(function* () {
      const store = yield* SourceFailures;
      const failures = pluginFailures(plugin, store);
      yield* failures.replace([report("test.unreachable")]);
      const [stored, ...others] = yield* current;
      assert.deepStrictEqual(others, []);
      assert.strictEqual(stored?.plugin, PluginName.make("test"));
      assert.strictEqual(stored?.failure.title, "pager.example is unreachable");
      assert.strictEqual(
        stored?.failure.message,
        "usine couldn't reach pager.example after 3 attempts.",
      );
      assert.strictEqual(stored?.failure.severity, "warning");
      assert.deepStrictEqual(stored?.failure.data, { host: "pager.example", attempts: 3 });
    }).pipe(Effect.provide(SourceFailures.layer)),
  );

  it.effect("refuses a code outside the catalog or without a title, and stores nothing", () =>
    Effect.gen(function* () {
      const store = yield* SourceFailures;
      const failures = pluginFailures(plugin, store);
      yield* failures.replace([report("test.unreachable")]);
      const before = yield* current;
      for (const refused of [
        [report("test.unreachable"), report("test.unknown")],
        [report("test.untitled")],
        [report("test.unreachable", { host: "pager.example" })],
      ]) {
        const error = yield* Effect.flip(failures.replace(refused));
        assert.strictEqual(error._tag, "PluginError");
        const after = yield* current;
        assert.deepStrictEqual(after, before);
      }
    }).pipe(Effect.provide(SourceFailures.layer)),
  );

  it.effect("keeps the core's failures of a plugin when the plugin replaces its own", () =>
    Effect.gen(function* () {
      const store = yield* SourceFailures;
      const failures = pluginFailures(plugin, store);
      yield* failures.replace([report("test.unreachable")]);
      const [own] = yield* current;
      assert(own !== undefined);
      yield* store.report(
        plugin.name,
        SourceFailure.make({ ...own.failure, key: "evaluation:pong:1", code: "usine.x" }),
      );
      yield* failures.replace([]);
      assert.deepStrictEqual(
        (yield* current).map(({ failure }) => failure.key),
        ["evaluation:pong:1"],
      );
    }).pipe(Effect.provide(SourceFailures.layer)),
  );
});
