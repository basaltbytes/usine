import { testTags } from "../../tooling/test/tags.mts";
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { tags: testTags } });
