#!/usr/bin/env bash
# Verifies a packaged Usine Desktop bundle against both a zero-setup instance
# folder (using the bundled @usine/server) and an instance folder with an
# instance-installed @usine/server and plugin sharing effect and @usine/plugin.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: smoke-packaged.sh --binary <path/to/usine-rune> --bundled-server-dir <path/to/server>

Runs `--smoke-test` with `PATH=/usr/bin:/bin` (proving zero system Node.js
dependency) for:
  1. An empty zero-setup instance directory (must select the bundled server).
  2. An instance directory with a compatible instance-local `@usine/server` and
     an installed ESM plugin sharing `effect` and `@usine/plugin` (must select
     the instance-local server and load the `echo` plugin).
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

binary=""
bundled_server_dir=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --binary)
      [ "$#" -ge 2 ] || die "--binary requires a path"
      binary="$2"
      shift 2
      ;;
    --bundled-server-dir)
      [ "$#" -ge 2 ] || die "--bundled-server-dir requires a path"
      bundled_server_dir="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

[ -n "$binary" ] || die "--binary is required"
[ -n "$bundled_server_dir" ] || die "--bundled-server-dir is required"
[ -x "$binary" ] || die "binary is not executable: $binary"
[ -d "$bundled_server_dir" ] || die "bundled server directory not found: $bundled_server_dir"
[ -f "$bundled_server_dir/node_modules/@usine/server/dist/main.js" ] || \
  die "bundled server is missing node_modules/@usine/server/dist/main.js: $bundled_server_dir"
[ -f "$bundled_server_dir/node_modules/@usine/plugin/package.json" ] || \
  die "bundled server is missing node_modules/@usine/plugin/package.json: $bundled_server_dir"

# Resolve a Node.js binary for fixture setup and JSON assertions only.
# The desktop binary itself always runs under `PATH=/usr/bin:/bin`.
bundled_node="$(dirname "$bundled_server_dir")/node/bin/node"
if [ -x "$bundled_node" ]; then
  node_bin="$bundled_node"
elif command -v node >/dev/null 2>&1; then
  node_bin="$(command -v node)"
else
  die "no Node.js binary found beside bundled server or on PATH for JSON assertions"
fi

work_dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/usine-smoke-packaged.XXXXXX")
trap 'rm -rf "$work_dir"' EXIT

run_smoke() {
  local instance_dir="$1"
  local out_file="$2"
  (
    unset USINE_SERVER_ENTRY USINE_NODE_BIN
    PATH=/usr/bin:/bin "$binary" --smoke-test "$instance_dir"
  ) > "$out_file"
}

# Check 1: Zero-setup bundled startup.
empty_dir="$work_dir/zero-setup"
zero_json="$work_dir/zero-setup.json"
mkdir -p "$empty_dir"

echo "==> Smoke check 1: zero-setup bundled startup"
run_smoke "$empty_dir" "$zero_json"

"$node_bin" --input-type=module - "$zero_json" "$bundled_server_dir" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const [jsonPath, bundledServerDir] = process.argv.slice(2);
const summary = JSON.parse(fs.readFileSync(jsonPath, "utf8"));

assert.equal(summary.ok, true, `expected ok=true, got ${JSON.stringify(summary)}`);
assert.equal(typeof summary.serverEntry, "string", "expected serverEntry string in summary");
assert.ok(summary.serverEntry.length > 0, "expected non-empty serverEntry");

const actualEntry = fs.realpathSync(summary.serverEntry);
const expectedRoot = fs.realpathSync(bundledServerDir);
assert.ok(
  actualEntry.startsWith(expectedRoot + path.sep),
  `expected zero-setup serverEntry (${actualEntry}) inside bundled server dir (${expectedRoot})`,
);

assert.ok(Array.isArray(summary.plugins) && summary.plugins.length > 0, "expected non-empty plugins list");
assert.ok(
  summary.plugins.some((p) => p.bundled === true && p.load === "Loaded"),
  `expected at least one loaded bundled plugin, got ${JSON.stringify(summary.plugins)}`,
);
for (const plugin of summary.plugins) {
  assert.equal(plugin.load, "Loaded", `plugin ${plugin.name} not Loaded: ${JSON.stringify(plugin)}`);
  assert.equal(plugin.reason, null, `plugin ${plugin.name} reported reason: ${JSON.stringify(plugin)}`);
}
console.log(
  `Zero-setup smoke passed: serverEntry=${actualEntry}, loadedPlugins=${summary.plugins.map((p) => p.name).join(",")}`,
);
NODE

# Check 2: Instance-installed plugin sharing effect and @usine/plugin.
plugin_dir="$work_dir/plugin-instance"
plugin_json="$work_dir/plugin-instance.json"
mkdir -p "$plugin_dir"
cp -R "$bundled_server_dir/node_modules" "$plugin_dir/node_modules"

"$node_bin" --input-type=module - "$bundled_server_dir" "$plugin_dir" <<'NODE'
import fs from "node:fs";
import path from "node:path";

const [bundledServerDir, pluginDir] = process.argv.slice(2);
const readVersion = (pkg) =>
  JSON.parse(
    fs.readFileSync(path.join(bundledServerDir, "node_modules", pkg, "package.json"), "utf8"),
  ).version;

const serverVersion = readVersion("@usine/server");
const pluginContractVersion = readVersion("@usine/plugin");
const effectVersion = readVersion("effect");

fs.writeFileSync(
  path.join(pluginDir, "package.json"),
  `${JSON.stringify(
    {
      name: "usine-smoke-plugin-instance",
      private: true,
      dependencies: {
        "@usine/server": serverVersion,
        "usine-plugin-echo": "1.0.0",
      },
    },
    null,
    2,
  )}\n`,
);

const echoDir = path.join(pluginDir, "node_modules", "usine-plugin-echo");
fs.mkdirSync(echoDir, { recursive: true });
fs.writeFileSync(
  path.join(echoDir, "package.json"),
  `${JSON.stringify(
    {
      name: "usine-plugin-echo",
      version: "1.0.0",
      type: "module",
      main: "index.js",
      exports: {
        ".": "./index.js",
      },
      peerDependencies: {
        "@usine/plugin": pluginContractVersion,
        effect: effectVersion,
      },
    },
    null,
    2,
  )}\n`,
);

fs.writeFileSync(
  path.join(echoDir, "index.js"),
  `import { definePlugin } from "@usine/plugin";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Layer, Option, Schema } from "effect";

export default definePlugin({
  name: "echo",
  settings: Schema.Struct({
    greeting: Schema.optionalKey(Schema.String),
  }),
  secrets: [],
  egress: [],
  uses: [],
  streams: [],
  factoryEvents: [],
  messages: [],
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.merge(Sources.none, Operations.none),
});
`,
);

fs.writeFileSync(
  path.join(pluginDir, "usine.yaml"),
  `version: 2
repos: []
plugins:
  echo:
    package: usine-plugin-echo
    greeting: hello
`,
);
NODE

echo "==> Smoke check 2: instance-installed plugin sharing effect and @usine/plugin"
run_smoke "$plugin_dir" "$plugin_json"

"$node_bin" --input-type=module - "$plugin_json" "$plugin_dir" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const [jsonPath, pluginDir] = process.argv.slice(2);
const summary = JSON.parse(fs.readFileSync(jsonPath, "utf8"));

assert.equal(summary.ok, true, `expected ok=true, got ${JSON.stringify(summary)}`);
assert.equal(typeof summary.serverEntry, "string", "expected serverEntry string in summary");

const actualEntry = fs.realpathSync(summary.serverEntry);
const expectedEntry = fs.realpathSync(
  path.join(pluginDir, "node_modules", "@usine", "server", "dist", "main.js"),
);
assert.equal(
  actualEntry,
  expectedEntry,
  `expected instance-local serverEntry (${expectedEntry}), got (${actualEntry})`,
);

assert.ok(Array.isArray(summary.plugins), "expected plugins array in summary");
for (const plugin of summary.plugins) {
  assert.equal(plugin.load, "Loaded", `plugin ${plugin.name} not Loaded: ${JSON.stringify(plugin)}`);
  assert.equal(plugin.reason, null, `plugin ${plugin.name} reported reason: ${JSON.stringify(plugin)}`);
}

const echo = summary.plugins.find((p) => p.name === "echo");
assert.deepEqual(
  echo,
  {
    name: "echo",
    bundled: false,
    package: "usine-plugin-echo",
    load: "Loaded",
    reason: null,
  },
  `expected loaded echo plugin, got ${JSON.stringify(summary.plugins)}`,
);
console.log(
  `Instance-plugin smoke passed: serverEntry=${actualEntry}, loadedPlugins=${summary.plugins.map((p) => p.name).join(",")}`,
);
NODE
