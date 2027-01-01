#!/usr/bin/env node
import { nodeVersionRefusal } from "@usine/core/node-version";

// The program loads modules that need `node:sqlite`, so it loads only after the version check.
const refusal = nodeVersionRefusal(process.versions.node);
if (refusal === undefined) await import("./program.ts");
else {
  process.stderr.write(`${refusal}\n`);
  process.exitCode = 1;
}
