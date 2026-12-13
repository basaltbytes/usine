import { testTags } from "../../tooling/test/tags.mts";
import { defineConfig } from "vitest/config";

// The Gateway tests run real cryptography, which slows down when the machine is busy.
export default defineConfig({ test: { tags: testTags, testTimeout: 30_000 } });
