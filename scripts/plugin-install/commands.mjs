// Checks usine plugin add, list, and remove as an operator runs them: with a global server and an
// instance folder that has no package.json, and in folders that create-usine scaffolds with npm and
// with pnpm. Each check names the bug that it catches.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { run } from "../packed-workspace.mjs";
import { freePort } from "./free-port.mjs";

const ECHO = "usine-plugin-echo";
const SERVER = "@usine/server";
const SENTRY = "@usine/plugin-sentry";
const START_SECONDS = 120;

const ENTRY = `secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
greeting: hello
`;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** A GitHub App that usine never reaches. The runtime needs App credentials to start. */
const unreachableApp = () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { USINE_GITHUB_APP_ID: "1", USINE_GITHUB_PRIVATE_KEY: privateKey };
};

/** Writes the configuration of an instance whose worker passes its preflight and runs no agent. */
const writeConfiguration = (folder) => {
  rmSync(join(folder, "projects"), { recursive: true, force: true });
  mkdirSync(join(folder, "projects", "main", "loops"), { recursive: true });
  mkdirSync(join(folder, "agents"), { recursive: true });
  writeFileSync(
    join(folder, "usine.yaml"),
    `version: 2
settings:
  web_pages: essential
repos:
  - name: acme/echo
projects:
  - id: main
    name: Main
    repositories: [acme/echo]
`,
  );
  writeFileSync(
    join(folder, "agents", "developer.md"),
    `---
harness: pi
model: openrouter/openai/gpt-6-astra
options: { effort: medium }
---

Answer each ping in one sentence.
`,
  );
};

/** Returns a digest of every path, link, and file in `folder`, or `missing`. */
const contentsOf = (folder) => {
  if (!existsSync(folder)) return "missing";
  const hash = createHash("sha256");
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : 1,
    )) {
      const child = join(path, entry.name);
      hash.update(child);
      if (entry.isSymbolicLink()) hash.update(realpathSync(child));
      else if (entry.isDirectory()) visit(child);
      else hash.update(readFileSync(child));
    }
  };
  visit(folder);
  return hash.digest("hex");
};

/**
 * Runs the checks in `scratch`. `packed` maps each workspace package to its tarball, `echo` is the
 * folder of the built echo plugin, and `registry` serves the locked external packages.
 */
export const checkPluginCommands = async ({ scratch, packed, echo, registry }) => {
  const folder = join(scratch, "plugin-commands");
  rmSync(folder, { recursive: true, force: true });
  const tarballs = join(folder, "tarballs");
  mkdirSync(tarballs, { recursive: true });
  const environment = {
    ...registry.environment,
    // pnpm reads no npm_config variable, and refuses a version whose age it doesn't know.
    pnpm_config_registry: registry.environment.npm_config_registry,
    pnpm_config_minimum_release_age: "0",
    // npm 12 takes a tarball only from the host of its registry, and these come from npmjs.org.
    npm_config_allow_remote: "all",
    ...unreachableApp(),
    USINE_ALLOW_VOLATILE_INSTANCE: "1",
    OPENROUTER_API_KEY: "not-a-real-key",
    ECHO_WEBHOOK_SECRET: "a webhook secret for the check",
    GIT_AUTHOR_NAME: "usine",
    GIT_AUTHOR_EMAIL: "check@usine.invalid",
    GIT_COMMITTER_NAME: "usine",
    GIT_COMMITTER_EMAIL: "check@usine.invalid",
  };
  const npm = (args, cwd) => run("npm", ["--no-audit", "--no-fund", ...args], cwd, environment);

  /**
   * Packs a copy of the package in `source` after `change` edits it, and publishes it, as each of
   * `versions` when they are given.
   */
  const publish = (source, change, versions) => {
    const copy = join(folder, "package");
    rmSync(copy, { recursive: true, force: true });
    cpSync(source, copy, { recursive: true, filter: (path) => !path.includes("node_modules") });
    const manifest = readJson(join(copy, "package.json"));
    change(manifest, copy);
    writeFileSync(join(copy, "package.json"), JSON.stringify(manifest));
    npm(["pack", "--ignore-scripts", "--pack-destination", tarballs], copy);
    const name = `${manifest.name.replace(/^@/u, "").replace("/", "-")}-${manifest.version}.tgz`;
    registry.publish(join(tarballs, name), versions);
  };
  const editPlugin = (copy, before, after) => {
    const file = join(copy, "dist", "plugin.js");
    const source = readFileSync(file, "utf8");
    assert(source.includes(before), `The built echo plugin has no ${before}`);
    writeFileSync(file, source.replace(before, after));
  };
  const publishEcho = (version, change = () => {}) =>
    publish(echo, (manifest, copy) => {
      manifest.version = version;
      change(manifest, copy);
    });
  /** Makes the plugin read a file of its package at each delivery, and refuse another content. */
  const readAtDelivery = (content) => (_manifest, copy) => {
    writeFileSync(join(copy, "dist", "content.txt"), content);
    const before = "const text = new TextDecoder().decode(delivery.body);";
    editPlugin(
      copy,
      before,
      `if (readFileSync(new URL("./content.txt", import.meta.url), "utf8") !== ${JSON.stringify(content)}) throw new Error("another content");
${before}`,
    );
    const file = join(copy, "dist", "plugin.js");
    writeFileSync(file, `import { readFileSync } from "node:fs";\n${readFileSync(file, "utf8")}`);
  };
  const noPlugin = (_manifest, copy) =>
    writeFileSync(join(copy, "dist", "plugin.js"), "export default { broken: true };\n");

  for (const tarball of packed.values()) registry.publish(tarball);
  const unpacked = join(folder, "unpacked");
  mkdirSync(unpacked);
  execFileSync("tar", ["-xzf", packed.get(SERVER), "-C", unpacked]);
  const { version } = readJson(join(unpacked, "package", "package.json"));
  const nextVersion = `${version}-next.check`.replace(/^(\d+)\.(\d+)\.\d+/u, "$1.$2.99");

  publishEcho("0.1.0", readAtDelivery("0.1.0"));
  // Only the oldest version accepts the server, behind more versions than one npm view reads.
  publish(
    echo,
    (manifest) => {
      Object.assign(manifest, { name: "usine-plugin-many", version: "0.1.0" });
    },
    [
      {},
      ...Array.from({ length: 501 }, (_, index) => ({
        version: `0.1.${index + 1}`,
        peerDependencies: { "@usine/plugin": "^9.0.0" },
      })),
    ],
  );
  publish(echo, (manifest) => {
    Object.assign(manifest, { name: "usine-plugin-future", version: "1.0.0" });
    manifest.peerDependencies["@usine/plugin"] = "^9.0.0";
  });
  publish(echo, (manifest) => {
    Object.assign(manifest, { name: "usine-plugin-future", version: "1.1.0" });
    manifest.peerDependencies["@usine/plugin"] = "^9.1.0";
  });
  publish(echo, (manifest, copy) => {
    Object.assign(manifest, { name: "usine-plugin-broken", version: "1.0.0" });
    noPlugin(manifest, copy);
  });

  /**
   * Returns how to run the CLI at `entryPoint` in the instance folder `directory`, with `variables`
   * in its environment.
   */
  const instanceOf = (directory, entryPoint, variables = {}) => {
    const command = (args, env = {}) =>
      spawnSync(process.execPath, [entryPoint, ...args], {
        cwd: directory,
        env: { ...environment, ...variables, ...env },
        encoding: "utf8",
      });
    const succeeded = (args, { status, stdout, stderr }) => {
      assert.equal(status, 0, `usine ${args.join(" ")} failed:\n${stdout}${stderr}`);
      return stdout;
    };
    const failed = (args, { status, stdout, stderr }) => {
      assert.notEqual(status, 0, `usine ${args.join(" ")} succeeded:\n${stdout}`);
      return stdout + stderr;
    };
    const usine = (...args) => succeeded(args, command(args));
    const refused = (...args) => failed(args, command(args));
    /**
     * Runs `usine plugin add` in a pseudo-terminal, where it opens `editor`, and returns what it
     * prints.
     */
    const addedInTerminal = (source, editor) => {
      const spawnTerminal =
        "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";
      const args = ["plugin", "add", source];
      const { status, stdout, stderr } = spawnSync(
        "python3",
        ["-c", spawnTerminal, process.execPath, entryPoint, ...args],
        { cwd: directory, env: { ...environment, EDITOR: editor }, encoding: "utf8" },
      );
      return succeeded(args, { status, stdout: stdout.replaceAll("\r\n", "\n"), stderr });
    };
    const edit = ["config", "edit", "plugin", "echo"];
    /** Runs `usine config edit plugin echo` with the shell command `editor` as the editor. */
    const edited = (editor) => succeeded(edit, command(edit, { EDITOR: editor }));
    const editRefused = (editor) => failed(edit, command(edit, { EDITOR: editor }));
    /** Returns an editor that runs `before` and then saves `text` as the entry. */
    const saving = (text, before = "true") => {
      const saved = join(folder, `saved-${createHash("sha256").update(text).digest("hex")}.yaml`);
      writeFileSync(saved, text);
      return `${before} && cp ${JSON.stringify(saved)}`;
    };
    /** The shell command that runs the CLI with `editor` on the same entry. */
    const inOtherTerminal = (editor) => {
      const script = join(folder, "other-terminal.sh");
      writeFileSync(
        script,
        `EDITOR=${JSON.stringify(editor).replaceAll("$", "\\$")} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(entryPoint)} ${edit.join(" ")} >/dev/null\n`,
      );
      return `sh ${JSON.stringify(script)}`;
    };
    /** Returns the stored configuration as `usine.yaml`. */
    const exported = () => {
      const target = join(folder, "exported");
      rmSync(target, { recursive: true, force: true });
      usine("config", "export", target);
      return readFileSync(join(target, "usine.yaml"), "utf8");
    };
    /** Starts the server, calls `check` with its origin and the loads of its plugins, and stops it. */
    const started = async (check = async () => {}) => {
      const port = await freePort();
      const logFile = join(folder, "usine-up.log");
      const log = createWriteStream(logFile);
      const up = spawn(process.execPath, [entryPoint, "up", "--port", String(port)], {
        cwd: directory,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
      });
      up.stdout.pipe(log, { end: false });
      up.stderr.pipe(log, { end: false });
      const exit = new Promise((done) => up.once("exit", done));
      const kill = () => up.kill("SIGKILL");
      process.once("exit", kill);
      const origin = `http://127.0.0.1:${port}`;
      const api = async (path) => {
        const token = readFileSync(join(directory, ".usine", "admin-token"), "utf8").trim();
        const response = await fetch(`${origin}/api/${path}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const body = await response.text();
        assert(response.ok, `${path} answered ${response.status}: ${body}`);
        return JSON.parse(body);
      };
      try {
        let loads;
        for (let waited = 0; waited < START_SECONDS && loads === undefined; waited++) {
          assert.equal(up.exitCode, null, "usine up stopped");
          await sleep(1000);
          const view = await api("configuration/plugins").catch(() => undefined);
          if (view?.plugins.every(({ load, running }) => running || load !== "Loaded")) {
            loads = Object.fromEntries(view.plugins.map((plugin) => [plugin.name, plugin]));
          }
        }
        assert(loads !== undefined, `The plugins don't run after ${START_SECONDS} seconds`);
        await check({ origin, loads, log: () => readFileSync(logFile, "utf8") });
      } catch (error) {
        console.error(readFileSync(logFile, "utf8").split("\n").slice(-60).join("\n"));
        throw error;
      } finally {
        up.kill("SIGTERM");
        await exit;
        process.removeListener("exit", kill);
        log.end();
      }
    };
    const echoLoads = (expected) =>
      started(async ({ loads }) => {
        assert.equal(loads.echo?.load, "Loaded", loads.echo?.reason);
        assert.equal(loads.echo.version, expected);
      });
    const listed = (name) =>
      usine("plugin", "list")
        .split("\n")
        .map((line) => line.split(/ {2,}/u))
        .find(([first]) => first === name);
    const plugins = join(directory, "plugins");
    return {
      directory,
      plugins,
      usine,
      refused,
      addedInTerminal,
      edited,
      editRefused,
      saving,
      inOtherTerminal,
      exported,
      started,
      echoLoads,
      listed,
    };
  };

  const entry = join(folder, "echo.yaml");
  writeFileSync(entry, ENTRY);
  const passed = (name) => console.log(`ok      ${name}`);

  const globalServer = (serverVersion) => {
    const prefix = join(folder, `global-${serverVersion}`);
    mkdirSync(prefix);
    npm(["install", "--global", "--prefix", prefix, `${SERVER}@${serverVersion}`], folder);
    return join(prefix, "lib", "node_modules", SERVER, "dist", "main.js");
  };
  /** Returns the status of a delivery to the echo webhook that is signed in `header`. */
  const deliver = async (origin, header) => {
    const body = JSON.stringify({ message: "ping" });
    const digest = createHmac("sha256", environment.ECHO_WEBHOOK_SECRET).update(body).digest("hex");
    const { status } = await fetch(`${origin}/webhooks/echo`, {
      method: "POST",
      headers: { "content-type": "application/json", [header]: `sha256=${digest}` },
      body,
    });
    return status;
  };

  const checkGlobalServer = async () => {
    const directory = join(folder, "global-instance");
    mkdirSync(directory);
    writeConfiguration(directory);
    const entryPoint = globalServer(version);
    const instance = instanceOf(directory, entryPoint);

    const untouched = contentsOf(instance.plugins);
    const refusal = instance.refused("plugin", "add", "usine-plugin-future");
    assert.match(refusal, /1\.1\.0 needs @usine\/plugin \^9\.1\.0, and this server has \d/u);
    assert.equal(contentsOf(instance.plugins), untouched);
    passed("a plugin whose versions all refuse the contract changes nothing on disk");

    assert.match(
      instance.refused("plugin", "add", "usine-plugin-broken", "--entry", entry),
      /usine-plugin-broken wasn't installed: .*default export/u,
    );
    assert.equal(contentsOf(instance.plugins), untouched);
    assert.equal(instance.listed("broken"), undefined);
    passed("a failed trial load leaves no package and no entry");

    const added = instance.usine("plugin", "add", ECHO, "--entry", entry);
    assert.match(added, /^Installing runs the package's install scripts/u);
    assert.match(added, /Installed echo 0\.1\.0\./u);
    assert.match(added, /Run usine up to load it\.\n$/u);
    assert(!existsSync(join(directory, "package.json")), "The instance has a package.json");
    assert.deepEqual(instance.listed("echo"), ["echo", ECHO, "0.1.0", "npm", "yes"]);
    await instance.echoLoads("0.1.0");
    passed("a global server loads a plugin that usine plugin add installed: one copy of effect");

    const entryFile = join(instance.plugins, "node_modules", ECHO, "dist", "plugin.js");
    const intact = readFileSync(entryFile, "utf8");
    for (const source of [ECHO, `${ECHO}@0.1.0`]) {
      writeFileSync(entryFile, "export default");
      assert.match(instance.usine("plugin", "add", source), /Installed echo 0\.1\.0\./u);
      assert.equal(readFileSync(entryFile, "utf8"), intact);
    }
    await instance.echoLoads("0.1.0");
    passed("usine plugin add repairs the damaged files of an installed version");

    publish(join(unpacked, "package"), (manifest) => {
      manifest.version = nextVersion;
    });
    const next = instanceOf(directory, globalServer(nextVersion));
    await next.echoLoads("0.1.0");
    assert(
      realpathSync(join(next.plugins, "node_modules", "effect")).includes(nextVersion),
      "The plugins use effect of the server that was replaced",
    );
    passed("the plugin loads after the server moves to another version with the same contract");

    const [header, nextHeader] = ["x-echo-signature", "x-echo-signature-2"];
    publishEcho("0.2.0", (manifest, copy) => {
      editPlugin(copy, `"${header}"`, `"${nextHeader}"`);
      readAtDelivery("0.2.0")(manifest, copy);
    });
    publishEcho("0.3.0", noPlugin);
    await next.started(async ({ origin }) => {
      assert.equal(await deliver(origin, header), 204);
      const replaced = next.usine("plugin", "add", `${ECHO}@0.2.0`);
      assert.match(replaced, /Installed echo 0\.2\.0\./u);
      assert.equal(await deliver(origin, header), 204);
      assert.equal(await deliver(origin, nextHeader), 401);
    });
    await next.started(async ({ loads, origin }) => {
      assert.equal(loads.echo.version, "0.2.0");
      assert.equal(await deliver(origin, nextHeader), 204);
    });
    passed("a replaced plugin doesn't change what the running server answers");

    const installed = contentsOf(next.plugins);
    next.refused("plugin", "add", `${ECHO}@0.3.0`);
    assert.equal(contentsOf(next.plugins), installed);
    await next.echoLoads("0.2.0");
    passed("a version that fails its trial load leaves the installed one");

    publishEcho("0.4.0", (_manifest, copy) =>
      editPlugin(copy, "greeting: Schema.NonEmptyString", "greeting: Schema.Finite"),
    );
    assert.match(
      next.refused("plugin", "add", `${ECHO}@0.4.0`),
      /its entry doesn't fit: plugins\.echo\.greeting/u,
    );
    assert.equal(contentsOf(next.plugins), installed);
    passed("a version that the entry doesn't fit leaves the installed one");

    const configuration = join(folder, "configuration");
    next.usine("config", "export", configuration);
    const loop = join(configuration, "projects", "main", "loops", "echo-ping.md");
    writeFileSync(
      loop,
      `---
trigger:
  on: echo.ping
  if: item.ping.origin == "webhook"
approval: required
agent: developer
---

Answer the ping {{ item.ping.id }}.
`,
    );
    next.usine("config", "import", configuration);
    assert.match(next.refused("plugin", "remove", "echo"), /Loops on echo: main\/echo-ping\./u);
    assert.deepEqual(next.listed("echo"), ["echo", ECHO, "0.2.0", "npm", "yes"]);
    rmSync(loop);
    next.usine("config", "import", configuration);
    next.usine("plugin", "remove", "echo");
    assert.equal(next.listed("echo"), undefined);
    assert(!existsSync(join(next.plugins, "node_modules", ECHO)), "The package is still installed");
    await next.started(async ({ loads }) => assert.equal(loads.echo, undefined));
    passed("usine plugin remove refuses while a loop listens, then removes the entry and package");

    const repository = join(folder, "echo-repository");
    cpSync(echo, repository, {
      recursive: true,
      filter: (path) => !/node_modules|dist/u.test(path),
    });
    const manifest = readJson(join(repository, "package.json"));
    manifest.scripts.prepare = manifest.scripts.build;
    writeFileSync(join(repository, "package.json"), JSON.stringify(manifest));
    const git = (...args) =>
      execFileSync("git", args, { cwd: repository, env: environment, encoding: "utf8" }).trim();
    git("init", "--quiet", "--initial-branch=main");
    git("add", ".");
    git("commit", "--quiet", "--message", "Add the echo plugin");
    const source = `git+${pathToFileURL(repository)}`;
    next.usine("plugin", "add", source, "--entry", entry);
    const lockfile = () => readFileSync(join(next.plugins, "package-lock.json"), "utf8");
    assert(lockfile().includes(`#${git("rev-parse", "HEAD")}`), "The lockfile has no commit");
    assert.equal(next.listed("echo")[3], source);
    await next.echoLoads("0.1.0");
    const recorded = git("rev-parse", "HEAD");
    git("commit", "--quiet", "--allow-empty", "--message", "Move the branch");
    next.usine("plugin", "add", source);
    assert(lockfile().includes(`#${recorded}`), "The same source moved the recorded commit");
    // As in a fresh checkout of the instance's repository.
    rmSync(join(next.plugins, "node_modules"));
    rmSync(join(next.plugins, ".installs"), { recursive: true });
    assert(
      next
        .usine("plugin", "list")
        .includes(`echo isn't installed. Run usine plugin add ${source}.`),
    );
    next.usine("plugin", "add", source);
    assert(lockfile().includes(`#${recorded}`), "The restore moved the recorded commit");
    await next.echoLoads("0.1.0");
    next.usine("plugin", "add", `${source}#main`);
    assert(lockfile().includes(`#${git("rev-parse", "HEAD")}`), "Another ref kept the old commit");
    passed(
      "a plugin that its repository's prepare script builds stays at its commit until another ref",
    );

    git("checkout", "--quiet", "-b", "renamed");
    writeFileSync(
      join(repository, "package.json"),
      JSON.stringify({ ...manifest, name: "usine-plugin-renamed" }),
    );
    git("commit", "--quiet", "--all", "--message", "Rename the package");
    const beforeRename = contentsOf(next.plugins);
    assert.match(
      next.refused("plugin", "add", `${source}#renamed`),
      /its package is usine-plugin-renamed, not usine-plugin-echo\. Run usine plugin remove echo first\./u,
    );
    assert.equal(contentsOf(next.plugins), beforeRename);
    passed("a ref with another package doesn't replace the installed plugin");

    // Sentry checks its settings with its token, which the admin sets after the command.
    const sentryEntry = join(folder, "sentry.yaml");
    writeFileSync(
      sentryEntry,
      `secrets: { token: SENTRY_AUTH_TOKEN }
organization: acme
projects: [api]
`,
    );
    assert.match(
      next.usine("plugin", "add", SENTRY, "--entry", sentryEntry),
      /Set SENTRY_AUTH_TOKEN in \.env\./u,
    );
    assert.equal(next.listed("sentry")[4], "yes");
    assert.equal(next.listed("echo")[4], "yes");
    passed("a plugin is declared before its secrets are set, beside another plugin");

    const terminal = join(folder, "terminal-instance");
    mkdirSync(terminal);
    const interactive = instanceOf(terminal, entryPoint);
    const template = join(folder, "template.yaml");
    const copyTemplate = join(folder, "copy-template.sh");
    writeFileSync(copyTemplate, `cp "$1" ${JSON.stringify(template)}\n`);
    assert.match(
      interactive.addedInTerminal(`${ECHO}@0.1.0`, `sh ${JSON.stringify(copyTemplate)}`),
      /Run usine config edit plugin echo to declare it\.\n$/u,
    );
    const shown = readFileSync(template, "utf8");
    assert.match(shown, /^package: "usine-plugin-echo"$/mu);
    assert.match(shown, /^#   webhook_secret: ECHO_WEBHOOK_SECRET # required/mu);
    assert.equal(interactive.listed("echo")[4], "no");
    assert.match(
      interactive.addedInTerminal(`${ECHO}@0.1.0`, interactive.saving(ENTRY)),
      /Run usine up to load it\.\n$/u,
    );
    assert.match(interactive.exported(), /greeting: hello/u);
    passed(
      "usine plugin add opens the plugin's settings in a terminal, and stores them once saved",
    );

    publishEcho("0.5.0", (_manifest, copy) =>
      editPlugin(copy, "greeting: Schema.NonEmptyString", 'greeting: Schema.Literal("hello")'),
    );
    const replacing = [process.execPath, entryPoint, "plugin", "add", `${ECHO}@0.5.0`]
      .map((arg) => JSON.stringify(arg))
      .join(" ");
    assert.match(
      interactive.editRefused(
        interactive.saving(
          `package: ${ECHO}\n${ENTRY.replace("hello", "incompatible")}`,
          `${replacing} >/dev/null`,
        ),
      ),
      /Another command changed echo\. Its entry wasn't saved\./u,
    );
    assert.equal(interactive.listed("echo")[2], "0.5.0");
    assert.match(interactive.exported(), /greeting: hello/u);
    passed("the editor stores no entry that was checked against a plugin that was replaced");

    // The package's install script runs another usine command while npm installs the package.
    publish(echo, (manifest) => {
      Object.assign(manifest, { name: "usine-plugin-slow", version: "1.0.0" });
      manifest.scripts.postinstall = 'sh "$USINE_CHECK_DURING_INSTALL"';
    });
    const overtaken = join(folder, "overtaken-instance");
    mkdirSync(overtaken);
    const during = join(folder, "during-install.sh");
    const overtaking = instanceOf(overtaken, entryPoint, { USINE_CHECK_DURING_INSTALL: during });
    const usineDuring = (...args) =>
      writeFileSync(
        during,
        `cd ${JSON.stringify(overtaken)} && ${[process.execPath, entryPoint, ...args].map((arg) => JSON.stringify(arg)).join(" ")}\n`,
      );
    const claimed = join(folder, "claimed");
    overtaking.usine("config", "export", claimed);
    const claimedFile = join(claimed, "usine.yaml");
    const unclaimed = readFileSync(claimedFile, "utf8");
    assert(unclaimed.includes("plugins: {}"), "The new instance declares a plugin");
    writeFileSync(
      claimedFile,
      unclaimed.replace("plugins: {}", `plugins: { echo: { package: ${ECHO} } }`),
    );
    usineDuring("config", "import", claimed);
    assert.match(
      overtaking.refused("plugin", "add", "usine-plugin-slow", "--entry", entry),
      /usine-plugin-echo is already the plugin echo\./u,
    );
    usineDuring("plugin", "add", `${ECHO}@0.1.0`);
    overtaking.usine("plugin", "remove", "echo");
    assert.match(
      overtaking.refused("plugin", "add", "usine-plugin-slow", "--entry", entry),
      /another command changed it/u,
    );
    assert.deepEqual(overtaking.listed("echo"), ["echo", ECHO, "0.1.0", "npm", "no"]);
    passed(
      "usine plugin add refuses when another command changes the plugins or the entries first",
    );

    const empty = join(folder, "empty-instance");
    mkdirSync(empty);
    const undeclared = instanceOf(empty, entryPoint);
    assert.match(
      undeclared.usine("plugin", "add", "usine-plugin-many"),
      /Run usine config edit plugin echo to declare it\./u,
    );
    assert.deepEqual(undeclared.listed("echo"), [
      "echo",
      "usine-plugin-many",
      "0.1.0",
      "npm",
      "no",
    ]);
    passed("the newest version that the server accepts installs, and stays without an entry");

    publish(echo, (manifest) => {
      Object.assign(manifest, { name: "usine-plugin-other-echo", version: "1.0.0" });
    });
    assert.match(
      undeclared.refused("plugin", "add", "usine-plugin-other-echo"),
      /usine-plugin-many is already the plugin echo\. Run usine plugin remove echo\./u,
    );
    assert.equal(undeclared.listed("echo")[1], "usine-plugin-many");
    passed("a package can't take the name of an installed plugin");

    assert.match(undeclared.edited("true"), /No configuration changes\./u);
    assert.match(
      undeclared.editRefused(undeclared.saving(`package: ${ECHO}\n${ENTRY}`)),
      /Expected package: usine-plugin-many\./u,
    );
    assert.equal(undeclared.listed("echo")[4], "no");
    const theirs = undeclared.saving(ENTRY.replace("hello", "theirs"));
    assert.match(
      undeclared.editRefused(undeclared.saving(ENTRY, undeclared.inOtherTerminal(theirs))),
      /No revision was written\./u,
    );
    assert.match(undeclared.exported(), /greeting: theirs/u);
    passed("the editor stores a saved entry that fits, and never replaces another admin's");

    undeclared.usine("plugin", "remove", "echo");
    const store = new DatabaseSync(join(empty, ".usine", "runtime.sqlite"));
    const migrations = () =>
      store.prepare("SELECT count(*) AS applied FROM usine_migrations").get().applied;
    store.exec("DELETE FROM usine_migrations WHERE id = (SELECT max(id) FROM usine_migrations)");
    const applied = migrations();
    assert.match(
      undeclared.refused("plugin", "add", "usine-plugin-many", "--entry", entry),
      /Nothing changed: the runtime store is from an older version\. Run usine up first\./u,
    );
    assert.equal(undeclared.listed("echo"), undefined);
    assert.equal(migrations(), applied);
    store.close();
    passed("usine plugin add changes nothing when the store needs a migration");
  };

  /** Scaffolds an instance with the packed create-usine, as `manager` does. */
  const scaffolded = (manager) => {
    const directory = join(folder, `${manager}-instance`);
    const tools = join(folder, "tools");
    if (!existsSync(tools)) {
      mkdirSync(tools);
      writeFileSync(join(tools, "package.json"), JSON.stringify({ private: true }));
      npm(["install", "create-usine"], tools);
    }
    run(
      process.execPath,
      [
        join(tools, "node_modules", "create-usine", "dist", "main.js"),
        "--template",
        "essential",
        directory,
      ],
      folder,
      { ...environment, npm_config_user_agent: manager },
    );
    writeConfiguration(directory);
    return instanceOf(directory, join(directory, "node_modules", SERVER, "dist", "main.js"));
  };

  const checkPnpmInstance = async () => {
    const instance = scaffolded("pnpm");
    const manifest = readFileSync(join(instance.directory, "package.json"), "utf8");
    instance.usine("plugin", "add", `${ECHO}@0.1.0`, "--entry", entry);
    assert.equal(readFileSync(join(instance.directory, "package.json"), "utf8"), manifest);
    await instance.echoLoads("0.1.0");
    passed("a plugin loads in an instance that pnpm installed");
  };

  const checkNpmInstance = async () => {
    const instance = scaffolded("npm");
    const manifestFile = join(instance.directory, "package.json");
    // The way that the earlier releases documented.
    npm(["install", "--save-exact", `${ECHO}@0.1.0`], instance.directory);
    const configuration = join(instance.directory, "usine.yaml");
    writeFileSync(
      configuration,
      `${readFileSync(configuration, "utf8")}plugins:
  echo:
    package: ${ECHO}
    secrets: { webhook_secret: ECHO_WEBHOOK_SECRET }
    greeting: kept
`,
    );
    await instance.started(async ({ loads, log }) => {
      assert.equal(loads.echo?.load, "Loaded", loads.echo?.reason);
      assert.match(log(), /To move it, run npm run usine -- plugin add usine-plugin-echo@0\.1\.0/u);
    });
    assert.equal(instance.listed("echo")[3], "instance package.json");
    const exported = (name) => {
      instance.usine("config", "export", join(folder, name));
      return readFileSync(join(folder, name, "usine.yaml"), "utf8");
    };
    const before = exported("before-move");
    const manifest = readFileSync(manifestFile, "utf8");
    instance.usine("plugin", "add", `${ECHO}@0.1.0`);
    assert.equal(instance.listed("echo")[3], "npm");
    assert.equal(exported("after-move"), before);
    assert.equal(readFileSync(manifestFile, "utf8"), manifest);
    npm(["uninstall", ECHO], instance.directory);
    await instance.echoLoads("0.1.0");
    passed("a plugin of the instance's package.json loads, and moves with its entry unchanged");

    execFileSync("git", ["init", "--quiet"], { cwd: instance.directory });
    instance.usine("upgrade", nextVersion);
    assert.equal(readJson(manifestFile).dependencies[SERVER], nextVersion);
    await instance.echoLoads("0.1.0");
    passed("usine upgrade leaves an added plugin at its version, and it loads");
  };

  await checkGlobalServer();
  await checkPnpmInstance();
  await checkNpmInstance();
};
