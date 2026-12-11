// Copies the OpenAPI document that the @usine/api build writes to public/openapi.json, which the
// site serves for download at /openapi.json. Build @usine/api first; the docs build depends on it.
import { copyFileSync } from "node:fs";

copyFileSync(
  new URL(import.meta.resolve("@usine/api/openapi.json")),
  new URL("./public/openapi.json", import.meta.url),
);
