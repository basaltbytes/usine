import assert from "node:assert/strict";
import { test } from "node:test";
import { lint, lintAs } from "./lint.mjs";

for (const [name, filename, source, expected] of [
  [
    "personification in JSX text",
    "components/example.tsx",
    `export const A = () => <p>Usine connects again by itself.</p>;`,
    /no-slop-copy[\s\S]*automatically/u,
  ],
  [
    "literary verb in strings.ts",
    "features/plugins/strings.ts",
    `export const bundled = "Ships with usine";`,
    /no-slop-copy[\s\S]*Bundled/u,
  ],
  [
    "template literal in strings.ts",
    "features/members/strings.ts",
    `export const line = (login: string) => \`This instance acts on GitHub as \${login}.\`;`,
    /no-slop-copy[\s\S]*acts on/u,
  ],
  [
    "AI buzzword in JSX attribute",
    "components/example.tsx",
    `export const A = () => <button aria-label="Streamline your workflow" />;`,
    /no-slop-copy[\s\S]*software-copy/u,
  ],
  [
    "filler phrase in settings-form.ts",
    "features/configuration/lib/settings-form.ts",
    `export const hint = "It's worth noting that this resets daily.";`,
    /no-slop-copy[\s\S]*filler phrase/u,
  ],
  [
    "personification in messages.ts",
    "packages/orchestrator/src/operator/plugins/messages.ts",
    `export const msg = "This worker takes no new attempts while paused.";`,
    /no-slop-copy[\s\S]*no new attempts start/u,
  ],
]) {
  test(`rejects ${name}`, () => {
    const result = filename.startsWith("packages/")
      ? lintAs(filename, source)
      : lint(filename, source);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, expected);
  });
}

for (const [name, filename, source] of [
  [
    "plain app copy in strings.ts",
    "features/plugins/strings.ts",
    `export const bundled = "Bundled";`,
  ],
  [
    "a comment in JSX",
    "components/example.tsx",
    `// Connects again by itself.\nexport const A = () => <p>Reconnecting automatically.</p>;`,
  ],
  [
    "a non-copy TypeScript helper outside markup",
    "lib/example.ts",
    `export const note = "ships with default options";`,
  ],
  [
    "a test file asserting on legacy fixtures",
    "features/plugins/plugins.test.tsx",
    `export const A = () => <p>Ships with usine</p>;`,
  ],
]) {
  test(`allows ${name}`, () => {
    const result = lint(filename, source);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
