import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function runeDependencyPaths(metadata) {
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const core = metadata.workspace_members.find((id) => packages.get(id).name === "usine-rune-core");
  if (!core) throw new Error("Missing usine-rune-core workspace member");

  const paths = new Map([[core, ["usine-rune-core"]]]);
  const violations = [];
  // Map iteration visits newly queued packages in breadth-first order.
  for (const [id, path] of paths) {
    for (const { pkg, dep_kinds } of nodes.get(id).deps) {
      if (paths.has(pkg) || !dep_kinds.some(({ kind }) => kind === null || kind === "build"))
        continue;
      const { name, source } = packages.get(pkg);
      const next = [...path, name];
      paths.set(pkg, next);
      if (source?.startsWith("git+https://github.com/anomalyco/rune")) {
        violations.push(next.join(" -> "));
      }
    }
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const metadata = execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version",
      "1",
      "--locked",
      "--offline",
      "--manifest-path",
      "apps/rune/Cargo.toml",
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  for (const path of runeDependencyPaths(JSON.parse(metadata))) {
    console.error(`Unexpected Rune dependency: ${path}`);
    process.exitCode = 1;
  }
}
