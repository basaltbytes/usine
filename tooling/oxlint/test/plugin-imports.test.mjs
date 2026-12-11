import assert from "node:assert/strict";
import { test } from "node:test";
import { lintAs } from "./lint.mjs";

const probePlugin = "packages/plugin-probe";

const rejects = (folder, specifier) => {
  const result = lintAs(`${folder}/example.ts`, `import "${specifier}";`);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /no-restricted-imports/);
};

const accepts = (folder, specifier) => {
  const result = lintAs(`${folder}/example.ts`, `import "${specifier}";`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
};

for (const specifier of [
  "@usine/engine/cursor",
  "@usine/orchestrator/orchestrator",
  "@usine/config/label",
  "@usine/expression/expression-engine",
  "@usine/api/needs",
  "@usine/github/polling",
]) {
  test(`rejects ${specifier} in @usine/plugin`, () => rejects("packages/plugin/src", specifier));
}

test("allows @usine/core in @usine/plugin", () =>
  accepts("packages/plugin/src", "@usine/core/plugin"));

for (const specifier of ["@usine/api/needs", "@usine/orchestrator/operator", "@usine/engine"]) {
  test(`rejects ${specifier} in a plugin package`, () => rejects(`${probePlugin}/src`, specifier));
}

for (const specifier of ["@usine/plugin/source", "@usine/core/plugin", "@usine/github/plugin"]) {
  test(`allows ${specifier} in a plugin package`, () => accepts(`${probePlugin}/src`, specifier));
}

test("rejects @usine/plugin in the web client", () => rejects("apps/web/src", "@usine/plugin"));

for (const source of [
  'import { GitHubIdentity } from "@usine/github/identity";',
  'import { GitHubApp } from "@usine/github/github-app";',
  'import { appIdentityLayer } from "@usine/github/identity/app";',
]) {
  test(`rejects a value import in a plugin package: ${source}`, () => {
    const result = lintAs(`${probePlugin}/src/example.ts`, source);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /no-restricted-imports/);
  });
}

for (const source of [
  'import type { GitHubIdentity } from "@usine/github/identity";\nexport type Identity = GitHubIdentity;',
  'import { type GitHubApp, WebhookDeliveryId } from "@usine/github/github-app";\nexport type App = GitHubApp;\nexport const id = WebhookDeliveryId;',
  'import { readsActors } from "@usine/github/identity";\nexport const reads = readsActors;',
]) {
  test(`allows a type import of the identity in a plugin package: ${source.split("\n")[0]}`, () => {
    const result = lintAs(`${probePlugin}/src/example.ts`, source);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
