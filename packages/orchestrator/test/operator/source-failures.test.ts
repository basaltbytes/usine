import { assert, describe, it } from "@effect/vitest";
import type { NeedView } from "@usine/api/needs";
import { ReadyOverview } from "@usine/api/overview";
import { PluginName, SourceFailure } from "@usine/core/plugin";
import { Option } from "effect";
import { partitionNeeds } from "../../src/operator/attention.ts";
import { SourceFailureFact } from "../../src/operator/needs/fact.ts";
import { withoutExplainedFailures } from "../../src/operator/source-failures.ts";

/** A need for `plugin`'s failure `key`, whose `Failure` cause names `cause`, if set. */
const need = (plugin: string, key: string, cause?: string): NeedView => {
  const fact = SourceFailureFact.make({
    id: `source-failure:${plugin}:${key}`,
    source: PluginName.make(plugin),
    failure: SourceFailure.make({
      key,
      code: `${plugin}.failed`,
      data: {},
      severity: "warning",
      title: `${key} failed`,
      message: "",
      repository: Option.none(),
      loop: Option.none(),
      repairs: [],
      cause:
        cause === undefined ? Option.none() : Option.some({ _tag: "Failure" as const, key: cause }),
    }),
  });
  const [completed] = partitionNeeds([fact], [], []).needsYou;
  if (completed === undefined) throw new Error(`The need for ${key} isn't completed`);
  return completed;
};

/** The IDs of the needs that an overview of `needs` shows. */
const shown = (needs: ReadonlyArray<NeedView>) =>
  withoutExplainedFailures(
    ReadyOverview.make({ projects: [], loops: [], needsYou: needs, webPages: "all" }),
  ).needsYou.map(({ id }) => id);

describe("withoutExplainedFailures", () => {
  it("leaves out a failure whose cause is another failure of the same plugin", () => {
    assert.deepStrictEqual(shown([need("alpha", "root"), need("alpha", "leaf", "root")]), [
      "source-failure:alpha:root",
    ]);
  });

  it("shows a failure whose cause names a failure of another plugin", () => {
    assert.deepStrictEqual(shown([need("alpha", "root"), need("beta", "leaf", "root")]), [
      "source-failure:alpha:root",
      "source-failure:beta:leaf",
    ]);
  });

  it("shows a failure whose cause names itself", () => {
    assert.deepStrictEqual(shown([need("alpha", "loop", "loop")]), ["source-failure:alpha:loop"]);
  });

  it("shows both failures whose causes name each other", () => {
    assert.deepStrictEqual(
      shown([need("alpha", "first", "second"), need("alpha", "second", "first")]),
      ["source-failure:alpha:first", "source-failure:alpha:second"],
    );
  });

  it("leaves out a failure whose cause leads into a cycle, and shows the cycle", () => {
    assert.deepStrictEqual(
      shown([
        need("alpha", "leaf", "first"),
        need("alpha", "first", "second"),
        need("alpha", "second", "first"),
      ]),
      ["source-failure:alpha:first", "source-failure:alpha:second"],
    );
  });
});
