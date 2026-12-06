import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const { version } = await read("../package.json");
const { version: serverVersion } = await read("../../../apps/server/package.json");
await writeFile(
  new URL("../dist/release.json", import.meta.url),
  `${JSON.stringify({ version, serverVersion }, null, 2)}\n`,
);

const templateSource = new URL("../../../examples/essential/", import.meta.url);
const templateTarget = new URL("../dist/templates/essential/", import.meta.url);
await rm(templateTarget, { recursive: true, force: true });
await mkdir(templateTarget, { recursive: true });
for (const file of [
  "usine.yaml",
  "agents/developer.md",
  "projects/main/loops/implement-issue.md",
]) {
  await mkdir(new URL("./", new URL(file, templateTarget)), { recursive: true });
  await cp(new URL(file, templateSource), new URL(file, templateTarget));
}
