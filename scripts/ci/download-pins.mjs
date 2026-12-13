import { readFileSync } from "node:fs";
import { workingFiles } from "./working-files.mjs";

const allowed = JSON.parse(readFileSync("scripts/ci/download-pins.json", "utf8"));
const dockerfiles = new Set(workingFiles(":(glob,icase)**/*Dockerfile*"));
const scripts = workingFiles(
  "*.sh",
  "*cloud-init*.yml",
  "*cloud-init*.yaml",
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml",
  "infra/*.mjs",
);

function pinned(url) {
  const path = url.split(/[?#]/u, 1)[0].replace(/^https?:\/\/[^/]+/u, "");
  return (
    /\/v?\d+\.\d+\.\d+(?:\/|$)/u.test(path) ||
    /@sha256:[\da-f]{64}\b/iu.test(url) ||
    /\$\{[A-Za-z_]\w*_VERSION\}/u.test(url)
  );
}

function* downloadArguments(file, line) {
  if (/^\s*(?:#|\/\/)/u.test(line)) return;
  if (dockerfiles.has(file)) {
    const add = /^\s*ADD\s+(.+)/iu.exec(line);
    if (add) {
      yield { tool: "add", args: add[1] };
      return;
    }
  }
  for (const command of line.split(/&&|\||;|\s+#/u)) {
    const match = /(?:^|[\s(`'"])(curl|wget)\s+(.+)/iu.exec(command);
    if (match) yield { tool: match[1].toLowerCase(), args: match[2] };
  }
}

function takesOutputPath(tool, flag) {
  if (tool === "add" || !flag) return false;
  if (flag.startsWith("--")) return flag === (tool === "curl" ? "--output" : "--output-document");
  // An attached filename, as in curl -ofoo, consumes the rest of the argument.
  const output = tool === "curl" ? "o" : "O";
  return /^-[A-Za-z0-9]+$/u.test(flag) && flag.indexOf(output) === flag.length - 1;
}

function* downloads(file, line) {
  for (const { tool, args } of downloadArguments(file, line)) {
    const words = args.replace(/^\[/u, "").match(/"[^"]*"|'[^']*'|[^\s)`]+/gu) ?? [];
    for (const [i, word] of words.entries()) {
      const url = word.replace(/^--url=/u, "").replace(/^['"]|['"]$/gu, "");
      if (/^https?:\/\//iu.test(url)) yield url;
      // Shell scripts also pass a URL variable or append a path to a base URL.
      if (takesOutputPath(tool, words[i - 1])) continue;
      if (/^\$(?:\{?\w*url\b|\w+\/|\{[^}]+\}\/)/iu.test(url)) yield url;
    }
  }
}

for (const file of new Set([...dockerfiles, ...scripts])) {
  // A continuation in a JavaScript template literal has two backslashes.
  const source = readFileSync(file, "utf8").replace(/\\{1,2}\r?\n/gu, "");
  for (const line of source.split(/\r?\n/u)) {
    for (const url of downloads(file, line)) {
      if (pinned(url) || allowed[file]?.[url]?.trim()) continue;
      console.error(
        `${file}: Pin ${url} or explain the exception in scripts/ci/download-pins.json.`,
      );
      process.exitCode = 1;
    }
  }
}
