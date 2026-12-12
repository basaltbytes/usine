import { assert, it } from "@effect/vitest";
import { isSourceItemKey, sourceItemKey } from "../src/item.ts";
import { PluginName } from "../src/plugin.ts";

it("accepts only keys built in the source's own namespace", () => {
  const source = PluginName.make("test");
  assert.isTrue(isSourceItemKey(source, sourceItemKey(source, ["alert", 7])));
  for (const key of ["", "7", "test:7", '["test-more",7]', '["test",{}]']) {
    assert.isFalse(isSourceItemKey(source, key));
  }
});
