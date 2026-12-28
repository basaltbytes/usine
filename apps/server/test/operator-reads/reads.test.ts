import { it, layer } from "@effect/vitest";
import { checkHistory, checkOverview, operatorReads } from "./fixture.ts";
import { checkReadTools, TOOL_CHECKS } from "./tools.ts";

const size = { initialItems: 301, openRuns: 1, history: true };
// The shared instance starts an HTTP server.
const options = { tags: ["timing"] };

// Writing the history takes about 2 seconds on an idle machine and over 10 on a loaded one.
layer(operatorReads(size), { excludeTestServices: true, timeout: "60 seconds" })((it) => {
  it.effect("keeps 300 done tasks and 837 runs below 1 MB", () => checkOverview(size), options);

  it.effect(
    "holds each run with its own item's event, prompt, and close time",
    checkHistory,
    options,
  );

  for (const { reads, tools, check } of TOOL_CHECKS)
    it.effect(
      `reads ${reads} through the operator tools in results that fit one tool result`,
      () => check(tools),
      options,
    );
});

it.effect("calls every read tool, or says why not", () => checkReadTools);
