// Writes the package's published artifacts from its build: openapi.json, the OpenAPI document
// with info.version set to the package's version, and messages/en.json, the core's message
// catalog, and dist/contract.txt, their fingerprint. Fails if an operation lacks x-usine-permission.
// Usage: node scripts/artifacts.mjs (after tsc -b)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Effect } from "effect";
import { messageCatalogJson } from "../dist/catalog.js";
import { catalogEntries } from "../dist/messages/messages.js";
import { operatorOpenApi, PERMISSION_EXTENSION, unmarkedOperations } from "../dist/openapi.js";
import { contractFingerprint } from "./contract.mjs";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const document = operatorOpenApi(version);
const unmarked = unmarkedOperations(document);
if (unmarked.length > 0) {
  process.stderr.write(
    `These operations have no ${PERMISSION_EXTENSION}. Add them to the permission table of their group in src/permissions.ts:\n${unmarked.join("\n")}\n`,
  );
  process.exit(1);
}
writeFileSync(new URL("openapi.json", root), json(document));

const catalog = Effect.runSync(messageCatalogJson(catalogEntries));
mkdirSync(new URL("messages/", root), { recursive: true });
writeFileSync(new URL("messages/en.json", root), json(catalog));
const contract = contractFingerprint({ document, catalog });
writeFileSync(new URL("dist/contract.txt", root), `${contract}\n`);
console.log(
  `Wrote openapi.json (${Object.keys(document.paths).length} paths, version ${version}), messages/en.json (${Object.keys(catalog.messages).length} codes) and dist/contract.txt (${contract}).`,
);
