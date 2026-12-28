#!/usr/bin/env node
// A stand-in for the docker CLI, with the commands that the SSH executor runs. Its containers have
// no processes or files of their own: `exec` runs the command on this machine with the container's
// variables. It keeps `containers/<name>.json` in `USINE_RESTART_TEST`, so a container outlives the
// server that started it. While containers are left, the first listings of the instance's containers
// fail, as when the daemon doesn't answer: as many as `cleanupFailures` in the plan (`plan.json`).
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const root = process.env.USINE_RESTART_TEST;
const containers = join(root, "containers");
mkdirSync(containers, { recursive: true });
const fileOf = (name) => join(containers, `${name}.json`);
const read = (name) => JSON.parse(readFileSync(fileOf(name), "utf8"));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const args = process.argv.slice(2);
const [command] = args;
const after = (flag) => args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []));
const requireContainer = (name) => {
  if (!existsSync(fileOf(name))) fail(`Error: No such container: ${name}`);
};

const list = () => {
  const names = readdirSync(containers).map((file) => file.slice(0, -".json".length));
  const failures = join(root, "cleanup-failures");
  const failed = existsSync(failures) ? readFileSync(failures, "utf8").length : 0;
  const { cleanupFailures } = JSON.parse(readFileSync(join(root, "plan.json"), "utf8"));
  const cleanup = after("--filter").some((filter) =>
    filter.startsWith("label=dev.usine.instance="),
  );
  if (cleanup && names.length > 0 && failed < cleanupFailures) {
    appendFileSync(failures, "x");
    fail("Cannot connect to the Docker daemon");
  }
  const [format = "{{.Names}}"] = after("--format");
  for (const name of names) {
    const { labels } = read(name);
    console.log(
      format
        .replaceAll("{{.Names}}", name)
        .replaceAll(/\{\{\.Label "([^"]+)"\}\}/gu, (_, label) => labels[label] ?? ""),
    );
  }
};

const run = () => {
  // The other containers check the image and prepare its caches, and leave nothing behind.
  if (!args.includes("--detach")) {
    if (args.includes("du")) console.log("0");
    else if (args.at(-1).includes("id -u")) console.log(`${process.getuid()} ${process.getgid()}`);
    return;
  }
  const entries = (lines) =>
    Object.fromEntries(
      lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  const [name] = after("--name");
  const variables = readFileSync(0, "utf8").split("\n").filter(Boolean);
  writeFileSync(
    fileOf(name),
    JSON.stringify({ labels: entries(after("--label")), environment: entries(variables) }),
  );
  console.log("0".repeat(64));
};

const inspect = () => {
  requireContainer(args.at(-1));
  const [format = ""] = after("--format");
  console.log(
    format
      .replace("{{.Id}}", "0".repeat(64))
      .replace("{{.State.Status}}", "running")
      .replace("{{.State.ExitCode}}", "0")
      .replace("{{.State.Running}}", "true")
      .replace("{{.State.OOMKilled}}", "false"),
  );
};

const exec = () => {
  const [name, program, ...rest] = args.slice(1).filter((arg) => arg !== "-i");
  requireContainer(name);
  if (program === "cat") return console.log("oom_kill 0");
  const { status } = spawnSync(program, rest, {
    env: { ...process.env, ...read(name).environment },
    stdio: "inherit",
  });
  process.exitCode = status ?? 137;
};

switch (command) {
  case "info":
    console.log(after("--format")[0] === "{{.DockerRootDir}}" ? root : `daemon ${root} overlay2`);
    break;
  case "image":
    console.log(`sha256:${"0".repeat(64)}`);
    break;
  case "volume":
  case "pull":
    break;
  case "ps":
    list();
    break;
  case "run":
    run();
    break;
  case "container":
    inspect();
    break;
  case "exec":
    exec();
    break;
  case "rm":
    for (const name of args.slice(1).filter((arg) => !arg.startsWith("--")))
      rmSync(fileOf(name), { force: true });
    break;
  default:
    fail(`The stand-in for docker has no ${args.join(" ")}`);
}
