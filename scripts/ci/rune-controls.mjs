import { readFileSync } from "node:fs";
import { rustCode } from "./rust-code.mjs";
import { workingFiles } from "./working-files.mjs";

const components = "apps/rune/src/ui/components/";
const owners = {
  checkbox: "Checkbox",
  radio: "SegmentedControl",
  radiogroup: "SegmentedControl",
  switch: "Switch",
  tab: "page_tab",
  tablist: "page_tabs",
};

for (const file of workingFiles(":(glob)apps/rune/src/ui/**/*.rs")) {
  if (file.startsWith(components)) continue;
  const code = rustCode(readFileSync(file, "utf8"), Object.keys(owners));
  for (const call of code.matchAll(/\.\s*role\s*\(\s*(?:r#*)?"(\w+)"/gu)) {
    const line = code.slice(0, call.index).split("\n").length;
    const role = call[1];
    console.error(
      `${file}:${line} builds its own ${role}. Use ${owners[role]} from ui::components.`,
    );
    process.exitCode = 1;
  }
}
