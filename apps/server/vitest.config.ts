import { testTags } from "../../tooling/test/tags.mts";
import { configDefaults, defineConfig } from "vitest/config";

const latencyTests = [
  "test/operator-reads/latency.test.ts",
  "test/coordinator/journal-latency.test.ts",
];

export default defineConfig({
  test: {
    tags: testTags,
    projects: [
      {
        extends: true,
        test: {
          name: "server",
          exclude: [...configDefaults.exclude, ...latencyTests],
        },
      },
      {
        extends: true,
        test: {
          name: "latency",
          include: latencyTests,
          // Measure latency after other server tests release the CPU.
          sequence: { groupOrder: 1 },
          fileParallelism: false,
        },
      },
    ],
  },
});
