import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const script = new URL("../install-agy.sh", import.meta.url).pathname;

const fakeInstaller = (version) => `#!/bin/sh
set -eu
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/agy" <<'EOF'
#!/bin/sh
echo '${version}'
EOF
chmod 0755 "$HOME/.local/bin/agy"
`;

const fakeCurl = `#!/bin/sh
out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift;;
    *) ;;
  esac
  shift
done
[ -f "$SERVED_INSTALLER" ] || { echo "curl: (22) 404" >&2; exit 22; }
if [ -n "$out" ]; then cp "$SERVED_INSTALLER" "$out"; else cat "$SERVED_INSTALLER"; fi
`;

const setUp = async (t, { servedVersion, binaries = "antigravity@1.6.5" } = {}) => {
  const directory = await mkdtemp(join(tmpdir(), "install-agy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  const installDir = join(directory, "install");
  const installerPath = join(directory, "install.sh");
  await Promise.all([mkdir(bin), mkdir(installDir)]);
  await writeFile(join(bin, "curl"), fakeCurl, { mode: 0o755 });
  if (servedVersion !== undefined) {
    await writeFile(installerPath, fakeInstaller(servedVersion), { mode: 0o755 });
  }
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    SERVED_INSTALLER: installerPath,
    AGY_INSTALL_DIR: installDir,
    HARNESS_BINARIES: binaries,
  };
  return { env, installed: join(installDir, "agy") };
};

const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

test("installs agy when the reported release meets or exceeds the minimum version", async (t) => {
  const { env, installed } = await setUp(t, { servedVersion: "1.6.5" });
  const { stdout } = await exec(script, [], { env });
  assert.equal((await stat(installed)).mode & 0o777, 0o755);
  assert.match(await readFile(installed, "utf8"), /1\.6\.5/);
  assert.match(stdout, /Antigravity CLI 1\.6\.5 installed/);
});

test("accepts a newer release from the rolling installer", async (t) => {
  const { env, installed } = await setUp(t, { servedVersion: "1.7.0" });
  const { stdout } = await exec(script, [], { env });
  assert.equal(await exists(installed), true);
  assert.match(stdout, /Antigravity CLI 1\.7\.0 installed/);
});

test("fails without installing when agy is older than the required version", async (t) => {
  const { env, installed } = await setUp(t, { servedVersion: "1.6.4" });
  await assert.rejects(exec(script, [], { env }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /older than required 1\.6\.5/);
    return true;
  });
  assert.equal(await exists(installed), false);
});

test("fails when downloading the installer script fails", async (t) => {
  const { env, installed } = await setUp(t);
  await assert.rejects(exec(script, [], { env }), (error) => {
    assert.notEqual(error.code, 0);
    return true;
  });
  assert.equal(await exists(installed), false);
});

test("exits cleanly without installing when HARNESS_BINARIES omits antigravity", async (t) => {
  const { env, installed } = await setUp(t, { binaries: "" });
  const { stdout } = await exec(script, [], { env });
  assert.equal(stdout, "");
  assert.equal(await exists(installed), false);
});
