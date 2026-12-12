// @module-tag timing
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CODEX_PROTOCOL } from "../../src/protocol/codex/version.ts";

const writeFiles = (root, files) => {
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
};

const listFiles = (root) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort();

/**
 * Copies `types.mjs` into a temporary package with a fake `codex` that reports `version` and whose
 * `app-server generate-ts` writes `generated`. The fake fails unless `CODEX_HOME` is an empty
 * directory.
 */
const copyPackage = (onTestFinished, { version, check, generated, existing }) => {
  const root = mkdtempSync(join(tmpdir(), "codex-types-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "packages/agents");
  cpSync(new URL("types.mjs", import.meta.url), join(pkg, "scripts/codex/types.mjs"));
  cpSync(
    new URL("../../src/protocol/codex/version.ts", import.meta.url),
    join(pkg, "src/protocol/codex/version.ts"),
  );
  const conformance = join(pkg, "protocol-conformance");
  writeFiles(conformance, { "check.ts": check });
  writeFiles(join(conformance, "codex"), existing);
  const template = join(root, "template");
  writeFiles(template, generated);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "codex"),
    `#!/bin/sh
set -eu
[ -d "$CODEX_HOME" ] && [ -z "$(ls -A "$CODEX_HOME")" ] || { echo "CODEX_HOME is not empty" >&2; exit 3; }
if [ "$*" = "--version" ]; then echo "codex-cli ${version}"; exit 0; fi
[ "$1 $2 $3 $4" = "app-server generate-ts --experimental --out" ] || { echo "unexpected arguments: $*" >&2; exit 4; }
mkdir -p "$5"
cp -R "${template}/." "$5"
`,
  );
  chmodSync(join(bin, "codex"), 0o755);
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        join(pkg, "scripts/codex/types.mjs"),
      ],
      {
        cwd: pkg,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
        timeout: 60_000,
      },
    );
  return { run, output: join(conformance, "codex") };
};

const check = `import type { A } from "./codex/A";
import type { B } from "./codex/v2/B";
import type * as Ours from "../src/protocol/codex/codex.ts";
`;
const generated = {
  "A.ts": 'import type { C } from "./v2/C";\nexport type A = C;\n',
  "D.ts": "export type D = string;\n",
  "Unused.ts": "export type Unused = string;\n",
  "v2/B.ts": "export type B = number;\n",
  "v2/C.ts": 'import type { D } from "../D";\nexport type C = D;\n',
  "v2/Unused.ts": 'import type { D } from "../D";\nexport type Unused = D;\n',
};
const existing = { "Stale.ts": "export type Stale = string;\n" };

describe("codex types", () => {
  it("writes only the generated files that check.ts imports, directly or transitively", ({
    onTestFinished,
  }) => {
    const fixture = copyPackage(onTestFinished, {
      version: CODEX_PROTOCOL.version,
      check,
      generated,
      existing,
    });
    const result = fixture.run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(listFiles(fixture.output)).toEqual(["A.ts", "D.ts", "v2/B.ts", "v2/C.ts"]);
    for (const file of listFiles(fixture.output)) {
      expect(readFileSync(join(fixture.output, file), "utf8")).toBe(generated[file]);
    }
  }, 60_000);

  it("refuses a Codex release other than the pinned one and keeps the checked-in types", ({
    onTestFinished,
  }) => {
    const fixture = copyPackage(onTestFinished, {
      version: "0.164.0",
      check,
      generated,
      existing,
    });
    const result = fixture.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Install Codex CLI ${CODEX_PROTOCOL.version}, the release in src/protocol/codex/version.ts`,
    );
    expect(listFiles(fixture.output)).toEqual(["Stale.ts"]);
    expect(readFileSync(join(fixture.output, "Stale.ts"), "utf8")).toBe(existing["Stale.ts"]);
  }, 60_000);

  it("refuses a check.ts that imports nothing from ./codex/ and keeps the checked-in types", ({
    onTestFinished,
  }) => {
    const fixture = copyPackage(onTestFinished, {
      version: CODEX_PROTOCOL.version,
      check: `import type { A } from './codex/A';\nimport type * as Ours from "../src/protocol/codex/codex.ts";\n`,
      generated,
      existing,
    });
    const result = fixture.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("protocol-conformance/check.ts imports nothing from ./codex/");
    expect(listFiles(fixture.output)).toEqual(["Stale.ts"]);
    expect(readFileSync(join(fixture.output, "Stale.ts"), "utf8")).toBe(existing["Stale.ts"]);
  }, 60_000);
});
