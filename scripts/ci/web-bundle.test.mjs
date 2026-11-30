import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { leakedServices, serviceKeys } from "./web-bundle.mjs";

const checker = fileURLToPath(new URL("./web-bundle.mjs", import.meta.url));
const operator = fileURLToPath(
  new URL("../../packages/orchestrator/src/operator", import.meta.url),
);

test("reads the key of every operator service and none of its views or HTTP middleware", () => {
  const keys = serviceKeys(operator);
  for (const key of [
    "@usine/orchestrator/operator/configuration/configuration/OperatorConfiguration",
    "@usine/orchestrator/operator/desk/desk/OperatorDesk",
    "@usine/orchestrator/operator/github-changes/github-changes/RunGitHubChanges",
    "@usine/orchestrator/operator/task/task/TaskReader",
    "@usine/orchestrator/operator/usage/usage/RunUsageReader",
  ]) {
    assert.ok(keys.includes(key), key);
  }
  assert.ok(!keys.includes("@usine/orchestrator/OperatorHttpPolicy"));
  assert.ok(!keys.some((key) => key.endsWith("View")));
});

test("fails when a bundle contains an operator service key and passes otherwise", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "usine-web-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = join(root, "operator");
  const assets = join(root, "assets");
  await mkdir(join(sources, "desk"), { recursive: true });
  await mkdir(assets);
  await writeFile(
    join(sources, "desk", "desk.ts"),
    'export class OperatorDesk extends Context.Service<\n  OperatorDesk,\n  { readonly desk: () => void }\n>()("@usine/orchestrator/operator/desk/desk/OperatorDesk") {}\n',
  );
  await writeFile(
    join(sources, "desk", "view.ts"),
    'export class DeskView extends Schema.Class<DeskView>("@usine/orchestrator/DeskView")({}) {}\n',
  );
  assert.deepEqual(serviceKeys(sources), ["@usine/orchestrator/operator/desk/desk/OperatorDesk"]);

  await writeFile(join(assets, "index.js"), 'var a=x("@usine/orchestrator/DeskView");\n');
  const clean = spawnSync(process.execPath, [checker, assets, sources], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);

  await writeFile(
    join(assets, "button.js"),
    "class e extends Ai()(`@usine/orchestrator/operator/desk/desk/OperatorDesk`){}\n",
  );
  const leak = spawnSync(process.execPath, [checker, assets, sources], { encoding: "utf8" });
  assert.equal(leak.status, 1);
  assert.match(leak.stderr, /button\.js: bundles operator services .*OperatorDesk/u);
  assert.doesNotMatch(leak.stderr, /index\.js/u);
});

test("refuses an unbuilt bundle and sources without a service", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "usine-web-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => leakedServices(join(root, "missing"), ["key"]), /run pnpm build first/u);
  assert.throws(() => serviceKeys(root), /No service key/u);
});
