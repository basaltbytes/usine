// Installs a plugin built outside the workspace in a scaffolded instance, as an operator does, and
// shows that a signed delivery to its webhook opens a run.
//
// It packs the server, create-usine, and @usine/plugin with the published packages they depend
// on; builds and packs examples/plugins/echo with npm against the packed @usine/plugin; scaffolds
// an instance with the packed create-usine; installs the plugin there with npm install
// --save-exact; declares it with a loop on echo.ping; starts usine up; and sends a signed delivery
// to /webhooks/echo. It fails unless a run opens from echo.ping, and when @usine/plugin-sentry is
// already in the instance's node_modules. Then it installs Sentry and runs the triage fixture.
// Every npm install takes the versions that pnpm-lock.yaml resolves.
//
// Usage: node scripts/check-plugin-install.mjs [scratch-directory]
import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startLockfileRegistry } from "./lockfile-registry/registry.mjs";
import {
  dependencyClosure,
  packPackages,
  publishedPackages,
  repository,
  run,
} from "./packed-workspace.mjs";

const scratch = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "usine-plugin-install-")));
const tarballs = join(scratch, "tarballs");
const tools = join(scratch, "tools");
const echo = join(scratch, "echo");
const instance = join(scratch, "instance");
const shims = join(scratch, "shims");

const PLUGIN = "usine-plugin-echo";
const SENTRY = "@usine/plugin-sentry";
const WEBHOOK_SECRET = randomBytes(24).toString("hex");

for (const folder of [tarballs, tools, echo, instance, shims]) {
  rmSync(folder, { force: true, recursive: true });
}
mkdirSync(tarballs, { recursive: true });
mkdirSync(tools, { recursive: true });
console.log(`Scratch directory: ${scratch}`);

const published = publishedPackages();
const server = dependencyClosure(published, ["@usine/server", "@usine/plugin"]);
const sentryPackages = dependencyClosure(published, [SENTRY]);
const scaffolder = dependencyClosure(published, ["create-usine"]);
const members = [
  ...new Map(
    [...server, ...scaffolder, ...sentryPackages].map((member) => [member.name, member]),
  ).values(),
];
const packed = packPackages(members, tarballs);
// The example plugin builds with typescript. create-usine also reads the user agent in this
// environment to choose its installer.
const { environment: npmEnvironment } = await startLockfileRegistry({
  members,
  tools: ["typescript"],
});
const npm = (args, cwd) => run("npm", ["--no-audit", "--no-fund", ...args], cwd, npmEnvironment);

const tarballsOf = (members) => members.map(({ name }) => packed.get(name));
if (server.some(({ name }) => name === SENTRY)) {
  console.error(`FAILED  @usine/server depends on ${SENTRY}; an instance installs it on its own.`);
  process.exit(1);
}

// A plugin author builds the plugin against the contract and packs it.
const example = join(repository, "examples", "plugins", "echo");
mkdirSync(echo);
for (const entry of ["package.json", "tsconfig.json", "README.md", "src"]) {
  cpSync(join(example, entry), join(echo, entry), { recursive: true });
}
npm(["install", "--no-save", packed.get("@usine/plugin"), packed.get("@usine/core")], echo);
npm(["pack", "--pack-destination", tarballs], echo);
const { version: pluginVersion } = JSON.parse(readFileSync(join(echo, "package.json"), "utf8"));
const pluginTarball = join(tarballs, `${PLUGIN}-${pluginVersion}.tgz`);

// create-usine installs the server version that it pins with `npm install`. That version isn't on
// the registry before its release, so the npm that it finds on PATH adds the packed tarballs.
writeFileSync(join(tools, "package.json"), JSON.stringify({ private: true }));
npm(["install", ...tarballsOf(scaffolder)], tools);
mkdirSync(shims);
writeFileSync(
  join(shims, "npm-with-tarballs.mjs"),
  `import { spawnSync } from "node:child_process";
const [command, ...rest] = process.argv.slice(2);
const args =
  command === "install" ? [command, ...rest, "--save-exact", ...${JSON.stringify(tarballsOf(server))}] : [command, ...rest];
const { status } = spawnSync("npm", args, {
  stdio: "inherit",
  env: { ...process.env, PATH: ${JSON.stringify(process.env.PATH ?? "")} },
});
process.exit(status ?? 1);
`,
);
writeFileSync(
  join(shims, "npm"),
  `#!/bin/sh\nexec node ${JSON.stringify(join(shims, "npm-with-tarballs.mjs"))} "$@"\n`,
);
chmodSync(join(shims, "npm"), 0o755);
run(
  process.execPath,
  [
    join(tools, "node_modules", "create-usine", "dist", "main.js"),
    "--template",
    "essential",
    instance,
  ],
  scratch,
  { ...npmEnvironment, PATH: `${shims}${delimiter}${process.env.PATH ?? ""}` },
);

// The operator installs the plugin, declares it, maps its secret, and writes a loop on its stream.
npm(["install", "--save-exact", pluginTarball], instance);
const manifest = JSON.parse(readFileSync(join(instance, "package.json"), "utf8"));
console.log(`Instance dependencies: ${JSON.stringify(manifest.dependencies)}`);
writeFileSync(
  join(instance, "usine.yaml"),
  `version: 2
settings:
  web_pages: essential
repos:
  - name: acme/echo
projects:
  - id: main
    name: Main
    repositories: [acme/echo]
plugins:
  echo:
    package: ${PLUGIN}
    secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
    greeting: hello from a packed install
`,
);
// usine up stops when no worker passes its preflight. Pi runs from the SDK installed with the
// server, so the local worker passes it with an API key that is never sent: the loop's runs wait
// for approval, and no attempt starts.
writeFileSync(
  join(instance, "agents", "developer.md"),
  `---
harness: pi
model: openrouter/openai/gpt-6-astra
effort: medium
---

Answer each ping in one sentence.
`,
);
rmSync(join(instance, "projects", "main", "loops"), { recursive: true, force: true });
mkdirSync(join(instance, "projects", "main", "loops"), { recursive: true });
writeFileSync(
  join(instance, "projects", "main", "loops", "echo-ping.md"),
  `---
trigger:
  on: echo.ping
  if: item.ping.origin == "webhook"
approval: required
agent: developer
---

Answer the ping {{ item.ping.id }}: {{ item.ping.greeting }}. {{ item.ping.message }}
`,
);
appendFileSync(join(instance, ".env"), `\nECHO_WEBHOOK_SECRET=${WEBHOOK_SECRET}\n`);

/** The folders of the packages named `name` anywhere under `modules`. */
const installedCopies = (modules, name) => {
  if (!existsSync(modules)) return [];
  const found = existsSync(join(modules, name, "package.json")) ? [join(modules, name)] : [];
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const packages = entry.name.startsWith("@")
      ? readdirSync(join(modules, entry.name)).map((child) => join(modules, entry.name, child))
      : [join(modules, entry.name)];
    for (const folder of packages) {
      found.push(...installedCopies(join(folder, "node_modules"), name));
    }
  }
  return found;
};

const failures = [];
const sentry = installedCopies(join(instance, "node_modules"), SENTRY);
if (sentry.length > 0) failures.push(`${SENTRY} is installed at ${sentry.join(", ")}.`);
else console.log(`ok      ${SENTRY} isn't in the instance's node_modules`);
for (const shared of ["effect", "@usine/plugin"]) {
  const copies = installedCopies(join(instance, "node_modules"), shared);
  if (copies.length !== 1) failures.push(`The instance has ${copies.length} copies of ${shared}.`);
}

const freePort = () =>
  new Promise((done, failed) => {
    const listener = createServer();
    listener.once("error", failed);
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address();
      listener.close(() => done(port));
    });
  });

// A GitHub App that usine never reaches: the runtime, which serves plugin webhooks, needs App
// credentials to start, and GitHub requests fail without stopping it.
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const logFile = join(scratch, "usine-up.log");
const log = createWriteStream(logFile);
const up = spawn(join(instance, "node_modules", ".bin", "usine"), ["up", "--port", String(port)], {
  cwd: instance,
  env: {
    ...npmEnvironment,
    USINE_ALLOW_VOLATILE_INSTANCE: "1",
    USINE_GITHUB_APP_ID: "1",
    USINE_GITHUB_PRIVATE_KEY: privateKey,
    OPENROUTER_API_KEY: "not-a-real-key",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
up.stdout.pipe(log);
up.stderr.pipe(log);
let exited = false;
up.once("exit", () => {
  exited = true;
});
const stop = async () => {
  if (exited) return;
  up.kill("SIGTERM");
  for (let waited = 0; waited < 30 && !exited; waited++) await sleep(1000);
  if (!exited) up.kill("SIGKILL");
};
process.once("exit", () => {
  if (!exited) up.kill("SIGKILL");
});

/** Calls `attempt` every second until it returns a value, for at most `seconds`. */
const poll = async (seconds, attempt) => {
  for (let elapsed = 0; elapsed < seconds && !exited; elapsed++) {
    const value = await attempt().catch(() => undefined);
    if (value !== undefined) return value;
    await sleep(1000);
  }
  return undefined;
};

const deliver = (body, secret = WEBHOOK_SECRET) =>
  fetch(`${origin}/webhooks/echo`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-echo-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  });

try {
  console.log(`Starting usine up on ${origin}; its log is ${logFile}`);
  // The echo source takes deliveries once the runtime runs the plugin and its preflight passed.
  const accepted = await poll(120, async () => {
    const response = await deliver(JSON.stringify({ message: "ping from check-plugin-install" }));
    return response.status === 204 ? response.status : undefined;
  });
  if (accepted === undefined) {
    failures.push("/webhooks/echo didn't take a signed delivery within 120 seconds.");
  } else {
    console.log("ok      /webhooks/echo took a signed delivery (204)");
    const forged = await deliver(JSON.stringify({ message: "forged" }), "not the secret");
    if (forged.status === 401)
      console.log("ok      /webhooks/echo refused a forged signature (401)");
    else failures.push(`/webhooks/echo answered ${forged.status} to a forged signature.`);

    const token = readFileSync(join(instance, ".usine", "admin-token"), "utf8").trim();
    const runs = await poll(60, async () => {
      const response = await fetch(`${origin}/api/views/navigation`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) return undefined;
      const navigation = await response.json();
      const opened = (navigation.projects ?? []).flatMap((project) => project.runs ?? []);
      return opened.length > 0 ? opened : undefined;
    });
    if (runs === undefined) {
      failures.push("No run opened from echo.ping within 60 seconds of the delivery.");
    } else {
      for (const opened of runs) {
        console.log(
          `ok      run ${opened.id} opened from echo.ping: ${JSON.stringify({
            loop: opened.loop,
            state: opened.state,
          })}`,
        );
      }
    }
  }
} finally {
  await stop();
  log.end();
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAILED  ${failure}`);
  const lines = readFileSync(logFile, "utf8").trimEnd().split("\n");
  console.error(`The last lines of ${logFile}:\n${lines.slice(-60).join("\n")}`);
  process.exit(1);
}
console.log(
  "A plugin built outside the workspace installs from a tarball in a scaffolded instance, and a signed delivery to its webhook opens a run.",
);

npm(["install", "--save-exact", packed.get(SENTRY)], instance);
cpSync(join(repository, "scripts", "sentry-triage.mjs"), join(instance, "sentry-triage.mjs"));
run(process.execPath, ["sentry-triage.mjs"], instance, {
  ...npmEnvironment,
  ECHO_WEBHOOK_SECRET: WEBHOOK_SECRET,
  SENTRY_AUTH_TOKEN: "fixture-token",
  SENTRY_CLIENT_SECRET: "fixture-client-secret",
});
