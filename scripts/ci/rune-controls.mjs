import { readFileSync } from "node:fs";
import { rustCode } from "./rust-code.mjs";
import { workingFiles } from "./working-files.mjs";

const components = "apps/rune/src/ui/components/";
const menu = "Menu from rune_kit";
const segmented = "SegmentedControl from ui::components";
const owners = {
  checkbox: "Checkbox from ui::components",
  menu,
  menuitem: menu,
  menuitemcheckbox: menu,
  menuitemradio: menu,
  option: "OptionList from ui::components",
  progressbar: "ProgressBar or usine_mark_running_el from ui::components",
  radio: segmented,
  radiogroup: segmented,
  switch: "Switch from ui::components",
  tab: "page_tab from ui::components",
  tablist: "page_tabs from ui::components",
};

for (const file of workingFiles(":(glob)apps/rune/src/ui/**/*.rs")) {
  if (file.startsWith(components)) continue;
  const code = rustCode(readFileSync(file, "utf8"), Object.keys(owners));
  for (const call of code.matchAll(/\.\s*role\s*\(\s*(?:r#*)?"(\w+)"/gu)) {
    const line = code.slice(0, call.index).split("\n").length;
    const role = call[1];
    console.error(`${file}:${line} builds its own ${role}. Use ${owners[role]}.`);
    process.exitCode = 1;
  }
}
