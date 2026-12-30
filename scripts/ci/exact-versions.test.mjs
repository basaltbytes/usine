import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

const manifest = (content) => JSON.stringify(content);

test("each dependency section of each package.json refuses a version that isn't exact", (t) => {
  const { write, baseline, run } = repository(t, "exact-versions");
  baseline({});
  const refused = {
    dependencies: { caret: "^1.2.3", tilde: "~1.2.3", partial: "1.2" },
    devDependencies: { comparator: ">=1.2.3", tag: "latest", any: "*" },
    optionalDependencies: { alias: "npm:@acme/tool@^1.2.3", hyphen: "1.2.3 - 2.0.0" },
    peerDependencies: { either: "1.2.3 || 2.0.0" },
  };
  write("package.json", manifest({ dependencies: { root: "^1.0.0" } }));
  write("packages/core/package.json", manifest(refused));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^package\.json: Set root in dependencies /mu);
  for (const [section, versions] of Object.entries(refused)) {
    for (const [name, version] of Object.entries(versions)) {
      const message = `packages/core/package.json: Set ${name} in ${section} to an exact version instead of ${version},`;
      assert.ok(result.stderr.includes(message), result.stderr);
    }
  }
});

test("exact versions, workspace links and catalog references pass", (t) => {
  const { write, baseline, run } = repository(t, "exact-versions");
  baseline({});
  write(
    "package.json",
    manifest({
      dependencies: { release: "1.2.3", candidate: "1.0.0-rc.6", build: "1.2.3+linux.1" },
      devDependencies: { alias: "npm:@acme/tool@1.2.3", link: "workspace:*", pin: "catalog:" },
      peerDependencies: { link: "workspace:^", pin: "catalog:peer" },
      engines: { node: ">=22" },
    }),
  );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test("the default and named catalogs refuse a range, and overrides keep theirs", (t) => {
  const { write, baseline, run } = repository(t, "exact-versions");
  baseline({});
  const overrides = 'overrides:\n  "undici@8": ^8.12.2\n';
  write("pnpm-workspace.yaml", `catalog:\n  effect: 4.1.7\n${overrides}`);
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);

  write(
    "pnpm-workspace.yaml",
    "catalog:\n  effect: ^4.1.7\ncatalogs:\n  next:\n    vite: ^8.4.1\n",
  );
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^pnpm-workspace\.yaml: Set effect in catalog /mu);
  assert.match(refused.stderr, /^pnpm-workspace\.yaml: Set vite in catalogs\.next /mu);
});

test("an exception requires a reason and covers one dependency in one section", (t) => {
  const { write, baseline, run } = repository(t, "exact-versions");
  const file = "packages/plugin/package.json";
  write(file, manifest({ peerDependencies: { effect: "^4.1.7" } }));
  baseline({ [file]: { peerDependencies: { effect: "  " } } });
  assert.equal(run().status, 1);

  baseline({ [file]: { peerDependencies: { effect: "The consumer provides effect." } } });
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);

  write(
    file,
    manifest({
      devDependencies: { effect: "^4.1.7" },
      peerDependencies: { effect: "^4.1.7", vite: "^8.4.1" },
    }),
  );
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Set effect in devDependencies /u);
  assert.match(refused.stderr, /Set vite in peerDependencies /u);
  assert.doesNotMatch(refused.stderr, /Set effect in peerDependencies /u);
});
