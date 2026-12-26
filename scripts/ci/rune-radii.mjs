import { readFileSync } from "node:fs";
import { rustCode } from "./rust-code.mjs";
import { workingFiles } from "./working-files.mjs";

for (const file of workingFiles(":(glob)apps/rune/src/ui/**/*.rs")) {
  const code = rustCode(readFileSync(file, "utf8"));
  for (const call of code.matchAll(/\.\s*(?:radius|corners)\s*\(/gu)) {
    let end = call.index + call[0].length;
    let depth = 1;
    while (depth && end < code.length) {
      if (code[end] === "(") depth++;
      if (code[end] === ")") depth--;
      end++;
    }
    const args = code.slice(call.index, end);
    for (const [value] of args.matchAll(/\b\d[\d_]*(?:\.\d*)?(?:e[+-]?\d+)?(?:f32|f64)?\b/giu)) {
      if (value === "0.0" || value === "999.0") continue;
      const line = code.slice(0, call.index).split("\n").length;
      console.error(`${file}:${line} uses radius ${value}. Use a theme radius token.`);
      process.exitCode = 1;
    }
  }
}
