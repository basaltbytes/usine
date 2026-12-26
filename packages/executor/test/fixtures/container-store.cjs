#!/usr/bin/env node
// A container CLI whose containers are files in $USINE_TEST_CONTAINERS that hold their labels and
// the arguments of their `run`. That directory identifies the store in `info`. A container whose name ends in "-stuck" can't be removed, and `ps`
// prints no labels for one whose name ends in "-malformed".
const fs = require("node:fs");
const path = require("node:path");

const [operation, ...args] = process.argv.slice(2);
const root = process.env.USINE_TEST_CONTAINERS;
const fail = (message, code) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};
const valuesOf = (option) => args.filter((_, index) => args[index - 1] === option);

switch (operation) {
  case "info": {
    const [format] = valuesOf("--format");
    process.stdout.write(`${format.replaceAll(/\{\{[^}]+\}\}/gu, fs.realpathSync(root))}\n`);
    break;
  }
  case "container": {
    const [subcommand, name] = args;
    if (subcommand !== "inspect") fail(`Unsupported container operation: ${subcommand}`, 1);
    if (!fs.existsSync(path.join(root, name))) fail(`Error: No such container: ${name}`, 1);
    process.stdout.write("[]\n");
    break;
  }
  case "rm":
    for (const name of args.filter((argument) => !argument.startsWith("-"))) {
      const file = path.join(root, name);
      if (!fs.existsSync(file)) fail(`Error response from daemon: No such container: ${name}`, 1);
      if (name.endsWith("-stuck")) fail(`Error response from daemon: cannot remove ${name}`, 1);
      fs.rmSync(file);
    }
    break;
  case "run": {
    const [name] = valuesOf("--name");
    const file = path.join(root, name);
    if (fs.existsSync(file)) fail(`docker: The container name "/${name}" is already in use`, 125);
    const labels = valuesOf("--label").map((label) => label.split(/=(.*)/su).slice(0, 2));
    fs.writeFileSync(file, JSON.stringify({ labels: Object.fromEntries(labels), args }));
    process.stdout.write("container-id\n");
    break;
  }
  case "ps": {
    const filters = valuesOf("--filter").map((filter) => filter.replace("label=", "").split("="));
    const [format] = valuesOf("--format");
    for (const name of fs.readdirSync(root)) {
      const { labels } = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
      if (filters.some(([key, value]) => labels[key] !== value)) continue;
      const row = format
        .replaceAll("{{.Names}}", name)
        .replaceAll(/\{\{\.Label "([^"]+)"\}\}/gu, (_, key) => labels[key] ?? "");
      process.stdout.write(`${name.endsWith("-malformed") ? name : row}\n`);
    }
    break;
  }
  default:
    fail(`Unsupported container operation: ${operation}`, 1);
}
