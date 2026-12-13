import { readFileSync } from "node:fs";
import { workingFiles } from "./working-files.mjs";

const allowed = JSON.parse(readFileSync("scripts/ci/download-pins.json", "utf8"));
const targets = workingFiles(
  ":(icase)*Dockerfile*",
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

function* downloads(line) {
  if (/^\s*(?:#|\/\/)/u.test(line)) return;
  for (const command of line.split(/&&|\||;|\s+#/u)) {
    const match = /(?:^|[\s(`'"])(?:curl|wget|ADD)\s+(.+)/iu.exec(command);
    if (!match) continue;
    const words = match[1].replace(/^\[/u, "").match(/"[^"]*"|'[^']*'|[^\s)`]+/gu) ?? [];
    for (const [i, word] of words.entries()) {
      const url = word.replace(/^--url=/u, "").replace(/^['"]|['"]$/gu, "");
      if (/^https?:\/\//iu.test(url)) yield url;
      // Shell scripts also pass a URL variable or append a path to a base URL.
      if (/^(?:-o|-O|--output|--output-document)$/u.test(words[i - 1])) continue;
      if (/^\$(?:\{?\w*url\b|\w+\/|\{[^}]+\}\/)/iu.test(url)) yield url;
    }
  }
}

for (const file of targets) {
  // A continuation in a JavaScript template literal has two backslashes.
  const source = readFileSync(file, "utf8").replace(/\\{1,2}\r?\n/gu, "");
  for (const line of source.split(/\r?\n/u)) {
    for (const url of downloads(line)) {
      if (pinned(url) || allowed[file]?.[url]?.trim()) continue;
      console.error(
        `${file}: Pin ${url} or explain the exception in scripts/ci/download-pins.json.`,
      );
      process.exitCode = 1;
    }
  }
}
