import { jsonKey } from "@usine/core/json-key";
import { DateTime, Option, Schema } from "effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The test fixture uses native subprocess handles and synchronous process operations
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  // @effect-diagnostics-next-line nodeBuiltinImport:off -- The synchronous fixture filesystem has no Effect FileSystem equivalent
} from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous Node path callbacks retain the host platform’s path semantics
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { UpgradeRecord } from "@usine/core/upgrade";

import { assert, expect } from "@effect/vitest";

const helper = readFileSync(new URL("../../src/upgrade/helper.sh", import.meta.url), "utf8");

const launchdAdapter = readFileSync(
  new URL("../../src/upgrade/launchd.sh", import.meta.url),
  "utf8",
);

/**
 * Runs a process as the server that launchd supervises. After `launchctl bootout` returned, it exits
 * at the helper's fifth wait, or only after a signal for `bootout-exceeded`.
 */
const liveServer = `command -p sleep 60 &
server_pid=$!
echo "$server_pid" > "$folder/server.pid"
waits=0
sleep() {
  echo "sleep $*" >> "$folder/commands"
  SECONDS=$((SECONDS+$1))
  waits=$((waits+1))
  if [ "$shutdown" != bootout-exceeded ] && [ "$waits" -eq 5 ]; then kill -KILL "$server_pid"; fi
  # The signal follows the 390 waits of the handover, and the process needs real time to exit.
  if [ "$waits" -gt 390 ]; then wait "$server_pid" || true; fi
}`;

/** How long one run of the helper may take in real time. */
export const helperTimeoutMs = 20_000;

/** The options of a test that runs the helper once or twice. */
export const slowCli = { timeout: 30_000 };

export const run = (
  scenario:
    | "good"
    | "open-attempts"
    | "engine-journal"
    | "bad-final-backup"
    | "retention"
    | "external-retention"
    | "external-low-space"
    | "external-instance-low-space"
    | "failed-retention"
    | "failed-prune"
    | "clock-skew-retention"
    | "low-space"
    | "invalid-retention"
    | "bad-api"
    | "bad-install"
    | "killed-after-install"
    | "killed-after-stop"
    | "killed-rollback-stop"
    | "refused-rollback-stop"
    | "killed-rollback-install"
    | "killed-after-rollback"
    | "full-disk-rollback"
    | "unsaved-rollback"
    | "unsaved-unrecorded-rollback"
    | "unsaved-plan"
    | "killed-rollback-unconfirmed-stop"
    | "killed-rollback-missing-copy"
    | "killed-rollback-refused-start"
    | "killed-rollback-held-lock"
    | "query-fails-once"
    | "pid-fails-once"
    | "pid-fails"
    | "unconfirmed-stop"
    | "refused-restart"
    | "hung-start"
    | "locked"
    | "broken-lock"
    | "unchanged-install"
    | "unchanged-unhealthy"
    | "previous-rollback"
    | "missing-rollback"
    | "invalid-rollback"
    | "other-rollback"
    | "bad-rollback"
    | "bad-stop"
    | "transient-target"
    | "transient-404"
    | "missing-404"
    | "migrated-api"
    | "migrated-external"
    | "migrated-good"
    | "migrated-startup-exit"
    | "migrated-startup-signal"
    | "migrated-startup-failure"
    | "migrated-startup-wait"
    | "migrated-startup-deadline"
    | "bad-backup"
    | "missing-backup"
    | "backup-hook"
    | "failed-backup-hook"
    | "hung-backup-hook"
    | "rollback-backup-hook"
    | "invalid-backup-hook"
    | "missing-backup-hook"
    | "non-executable-backup-hook",
  shutdown:
    | "normal"
    | "exit-term"
    | "exit-kill"
    | "stuck"
    | "bootout-36"
    | "bootout-124"
    | "bootout-exceeded" = "normal",
  manager: "systemd" | "launchd" = "systemd",
  /** The runtime database that the previous server left, which the upgrade's copy then replaces. */
  journal = Option.none<string>(),
) => {
  const root = realpathSync(mkdtempSync(join(sqliteTempDirectory(), "usine-upgrade-helper-")));
  const executables = realpathSync(mkdtempSync(join(tmpdir(), "usine-upgrade-commands-")));
  const storage = join(root, ".usine");
  const folder = join(storage, "upgrade");
  const externalBackups =
    scenario === "external-retention" ||
    scenario === "external-low-space" ||
    scenario === "external-instance-low-space" ||
    scenario === "migrated-external";
  const backupRoot = externalBackups ? join(executables, 'external backup "folder"') : folder;
  const prefix = join(root, "custom prefix");
  const packageFolder = join(prefix, "lib/node_modules/@usine/server");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(packageFolder, "dist"), { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../../dist/main.js", import.meta.url)),
    join(packageFolder, "dist/main.js"),
  );
  writeFileSync(join(packageFolder, "package.json"), jsonKey({ version: "1.0.0" }));
  writeFileSync(join(folder, "installed"), "@usine/server@1.0.0");
  writeFileSync(join(folder, "running"), "@usine/server@1.0.0");
  writeFileSync(join(folder, "commands"), "");
  writeFileSync(join(folder, "state"), "active");
  if (scenario === "unsaved-plan") mkdirSync(join(folder, "restore-plan"));
  const command = (name: string, body: string) => {
    const path = join(executables, name);
    writeFileSync(path, `#!/bin/bash\n${body}\n`);
    chmodSync(path, 0o700);
  };
  const query = (file: string, sql: string) => {
    const database = new DatabaseSync(file);
    try {
      return database.prepare(sql).all();
    } finally {
      database.close();
    }
  };
  if (Option.isSome(journal)) copyFileSync(journal.value, join(storage, "runtime.sqlite"));
  const runtime = new DatabaseSync(join(storage, "runtime.sqlite"));
  runtime.exec("CREATE TABLE configuration (kind TEXT, value TEXT)");
  runtime.exec("INSERT INTO configuration VALUES ('settings', 'before')");
  if (scenario === "open-attempts") {
    runtime.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    runtime.exec("CREATE TABLE attempts (run INTEGER, state TEXT)");
    runtime.exec("CREATE TABLE transcript (run INTEGER, entry TEXT)");
    runtime.exec("INSERT INTO attempts VALUES (1, 'running'), (2, 'running')");
    runtime.exec("INSERT INTO transcript VALUES (1, 'started'), (2, 'started')");
  }
  runtime.close();
  // The durable storage that an earlier version left, which no upgrade step reads or writes.
  const durable = new DatabaseSync(join(storage, "durable.sqlite"));
  durable.exec("CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES ('before')");
  durable.close();
  if (scenario === "bad-backup") writeFileSync(join(storage, "runtime.sqlite"), "not SQLite");
  try {
    const databaseBytes = statSync(join(storage, "runtime.sqlite")).size;
    if (scenario === "low-space") {
      command("df", `printf 'Avail\\n${databaseBytes * 2 - 1}\\n'`);
    }
    if (externalBackups) {
      command(
        "df",
        `available=${databaseBytes * 2}
if { [ "$scenario" = external-low-space ] && [ "\${!#}" != "$folder" ]; } ||
   { [ "$scenario" = external-instance-low-space ] && [ "\${!#}" = "$folder" ]; }; then
  available=$((available-1))
fi
printf 'Avail\\n%s\\n' "$available"`,
      );
    }
    if (scenario === "retention" || scenario === "external-retention") {
      mkdirSync(backupRoot, { recursive: true });
      mkdirSync(join(backupRoot, "operator-files"));
      writeFileSync(join(backupRoot, "backup.notes"), "keep");
    }
    if (
      scenario === "failed-retention" ||
      scenario === "clock-skew-retention" ||
      scenario === "failed-prune"
    ) {
      for (let backup = 0; backup < 3; backup++) {
        const old = join(backupRoot, `backup.old0000${backup}`);
        mkdirSync(old);
        const modified = DateTime.toDate(
          DateTime.makeUnsafe({ year: 2100, month: 1, day: backup + 1 }),
        );
        utimesSync(old, modified, modified);
      }
    }
    if (scenario === "unsaved-rollback" || scenario === "unsaved-unrecorded-rollback") {
      command("mv", 'if [[ "${!#}" = */restore-pending ]]; then exit 1; fi\nexec /bin/mv "$@"');
    }
    if (scenario === "broken-lock") command("flock", "exit 69");
    if (scenario === "failed-prune") {
      command("rm", 'if [[ "$*" = *backup.* ]]; then exit 1; fi\nexec /bin/rm "$@"');
    }
    command(
      "npm",
      `echo "$*" >> "$folder/commands"
manifest="$4/lib/node_modules/@usine/server/package.json"
if [[ "$4" = */download ]]; then
  count=0
  if [ -f "$folder/downloads" ]; then count=$(cat "$folder/downloads"); fi
  count=$((count + 1))
  echo "$count" > "$folder/downloads"
  case "$scenario" in
    transient-target|transient-404|missing-404)
      if [ "$count" -lt 3 ] || [[ "$scenario" = missing-* ]]; then
        case "$scenario" in
          *target) echo 'npm error code ETARGET' >&2;;
          *404) echo 'npm ERR! code E404' >&2;;
        esac
        exit 1
      fi;;
  esac
  exit 0
fi
if [ "$5" = @usine/server@2.0.0 ]; then
  case "$scenario" in
    bad-install) rm "$manifest"; echo 'npm error code EACCES' >&2; exit 1;;
    unchanged-install|unchanged-unhealthy) echo 'npm error code EACCES' >&2; exit 1;;
  esac
fi
if [ "$5" = @usine/server@1.0.0 ]; then
  case "$scenario" in
    bad-rollback) exit 1;;
    missing-rollback) rm "$manifest"; exit 1;;
    invalid-rollback) echo '{' > "$manifest"; exit 1;;
    other-rollback) echo '{"version":"0.9.0"}' > "$manifest"; exit 1;;
  esac
fi
echo "$5" > "$folder/installed"
printf '{"version":"%s"}' "\${5#@usine/server@}" > "$manifest"
case "$scenario:$5" in
  killed-after-install:*|killed-rollback-*:@usine/server@1.0.0)
    touch "$folder/killed"
    kill -KILL "$(cat "$folder/helper.pid")"
    if [ "$scenario" = killed-rollback-missing-copy ]; then rm -f "$folder"/backup.*/runtime.sqlite; fi
    # This process inherited the lock from the killed helper, and holds it until it exits.
    if [ "$scenario" = killed-rollback-held-lock ]; then
      while [ -d "$folder" ] && [ ! -f "$folder/lock-probe" ]; do sleep 0.05; done
    fi;;
esac
if [ "$scenario" = previous-rollback ] && [ "$5" = @usine/server@1.0.0 ]; then exit 1; fi`,
    );
    command(
      "systemctl",
      `echo "$*" >> "$folder/commands"
if [ "$1" = stop ] && [ "$scenario" = bad-stop ]; then exit 1; fi
if [ "$1" = stop ] && [ "$scenario" = refused-rollback-stop ] &&
  [ "$(cat "$folder/installed")" = @usine/server@2.0.0 ]; then exit 1; fi
if [ "$1" = stop ] && [ "$scenario" = killed-rollback-stop ] && [ ! -f "$folder/killed" ] &&
  [ "$(cat "$folder/installed")" = @usine/server@2.0.0 ]; then
  touch "$folder/killed"
  kill -KILL "$(cat "$folder/helper.pid")"
  exit 1
fi
if [ "$1" = stop ]; then
  echo inactive > "$folder/state"
  : > "$folder/running"
  rm -f "$folder/pid-read"
  if [ "$scenario" = open-attempts ] && [ ! -f "$folder/stopped" ]; then
    touch "$folder/stopped"
    node "$folder/database.cjs" finish
  fi
  if [ "$scenario" = bad-final-backup ]; then
    mkdir -p "$(echo "$folder"/backup.*)/final.sqlite/occupied"
  fi
  if [ "$shutdown" != normal ] || [ "$scenario" = query-fails-once ]; then echo deactivating > "$folder/state"; fi
fi
if [ "$2" = --property=MainPID ]; then
  if [ "$scenario" = pid-fails ]; then exit 1; fi
  if [ "$scenario" = pid-fails-once ]; then
    if [ ! -f "$folder/pid-refused" ]; then touch "$folder/pid-refused"; exit 1; fi
    rm "$folder/pid-refused"
  fi
  if [ "$shutdown" = normal ] || { [ "$shutdown" = exit-kill ] && [ ! -f "$folder/pid-read" ]; }; then
    echo 0
  else
    bash -c 'exit 0' &
    exited_pid=$!
    wait "$exited_pid"
    echo "$exited_pid"
    if [ "$shutdown" != stuck ]; then echo inactive > "$folder/state"; fi
  fi
  touch "$folder/pid-read"
fi
if [ "$1" = start ] && [ "$(cat "$folder/state")" != active ]; then
  case "$scenario:$(cat "$folder/installed")" in
    refused-restart:*|killed-rollback-refused-start:@usine/server@1.0.0) exit 1;;
  esac
  if [ "$scenario" = hung-start ] && [ "$(cat "$folder/installed")" = @usine/server@2.0.0 ]; then exec sleep 60; fi
  if [ "$(cat "$folder/installed")" = @usine/server@2.0.0 ] && [ "$scenario" = migrated-startup-failure ]; then exit 1; fi
  echo active > "$folder/state"
  cp "$folder/installed" "$folder/running"
  printf '%043d' "$(cat "$folder/installed" | tr -cd '0-9')" > "$folder/../admin-token"
  if [ "$(cat "$folder/installed")" = @usine/server@2.0.0 ]; then
    case "$scenario" in
      migrated-*|missing-backup|killed-rollback-*|killed-after-rollback|full-disk-rollback|unsaved-*rollback) node "$folder/database.cjs" migrate;;
      open-attempts) node "$folder/database.cjs" change-attempts;;
      engine-journal) node "$folder/database.cjs" change-journal;;
    esac
    # Stands in for a full disk: no later write of the record or of the pending restore succeeds.
    case "$scenario" in full-disk-rollback|unsaved-unrecorded-rollback)
      mkdir "$folder/result.tmp" "$folder/restore-pending.tmp";;
    esac
    if [ "$scenario" = missing-backup ]; then rm -f "$folder"/backup.*/runtime.sqlite; fi
  else
    node "$folder/database.cjs" kinds >> "$folder/previous-starts"
    if [ "$scenario" = killed-after-rollback ]; then node "$folder/database.cjs" write; fi
    if [ "$scenario" = open-attempts ]; then node "$folder/database.cjs" resume >> "$folder/resumed"; fi
  fi
fi
if [ "$2" = --property=ActiveState ]; then
  # The helper asks this hundreds of times in a run, so the answer starts no further process.
  read -r state < "$folder/state"
  case "$scenario:$state" in
    unconfirmed-stop:inactive|refused-restart:inactive)
      echo 'Failed to get properties: Connection timed out' >&2; exit 1;;
    killed-rollback-unconfirmed-stop:*)
      if [ -f "$folder/killed" ]; then echo 'Failed to get properties: Connection timed out' >&2; exit 1; fi;;
    killed-after-stop:inactive) kill -KILL "$(cat "$folder/helper.pid")"; exit 1;;
    query-fails-once:deactivating)
      # The first question fails while the server hands over, which takes it three more.
      echo asked >> "$folder/asked"
      case $(($(wc -l < "$folder/asked"))) in 1) exit 1;; 4) state=inactive; echo "$state" > "$folder/state";; esac;;
  esac
  echo "$state"
fi
if [ "$2" = --property=ExecMainCode ]; then
  if [ "$scenario" = migrated-startup-signal ]; then echo 2; else echo 1; fi
fi
if [ "$2" = --property=ExecMainStatus ]; then
  if [ "$scenario" = migrated-startup-signal ]; then echo 15; else echo 1; fi
fi`,
    );
    if (manager === "launchd") {
      command(
        "timeout",
        `if [[ "$*" = *final.sqlite* ]] && [ -f "$folder/server.pid" ]; then
  if kill -0 "$(cat "$folder/server.pid")" 2>/dev/null; then state=running; else state=exited; fi
  echo "final backup while server=$state" >> "$folder/commands"
fi
exec "$real_timeout" "$@"`,
      );
      command(
        "launchctl",
        `echo "launchctl $*" >> "$folder/commands"
case "$1" in
  print)
    if [ -f "$folder/unloaded" ]; then exit 113; fi
    if [ "$(cat "$folder/state")" = active ]; then
      echo 'state = running'
      if [ -f "$folder/server.pid" ]; then echo "  pid = $(cat "$folder/server.pid")"; fi
    else
      echo 'state = waiting'
      if [ "$scenario" = migrated-startup-signal ]; then
        echo 'last terminating signal = Terminated: 15'
      else
        echo 'last exit code = 1'
      fi
    fi;;
  bootout)
    if [ "$scenario" = bad-stop ]; then exit 1; fi
    systemctl stop
    touch "$folder/unloaded"
    if [ -f "$folder/server.pid" ]; then
      case "$shutdown" in bootout-124) exit 124;; *) exit 36;; esac
    fi
    case "$scenario" in unconfirmed-stop|refused-restart) exit 124;; esac;;
  bootstrap)
    if [ ! -f "$folder/unloaded" ]; then exit 5; fi
    rm "$folder/unloaded"
    systemctl start;;
  kickstart) exit 0;;
  *) exit 1;;
esac`,
      );
    }
    command(
      "curl",
      `url=\${!#}
echo "curl $url" >> "$folder/commands"
installed=$(cat "$folder/installed")
if [[ "$url" = */api/ready ]]; then
  if [ "$installed" = @usine/server@2.0.0 ]; then
    case "$scenario" in
      migrated-startup-exit|migrated-startup-signal)
        echo failed > "$folder/state"
        : > "$folder/running"
        printf '503'; exit 0;;
      migrated-startup-deadline) printf '503'; exit 0;;
      migrated-startup-wait)
        if [ ! -f "$folder/readiness-checked" ]; then
          touch "$folder/readiness-checked"
          printf '503'; exit 0
        fi;;
    esac
  fi
  printf '200'
  exit 0
fi
read -r authorization
[ "$authorization" = "Authorization: Bearer $(< "$folder/../admin-token")" ] || exit 1
if [ "$scenario" = unchanged-unhealthy ]; then exit 1; fi
if [ "$scenario" = killed-after-rollback ] && [ "$installed" = @usine/server@1.0.0 ]; then
  kill -KILL "$(cat "$folder/helper.pid")"
fi
if [ "$installed" = @usine/server@2.0.0 ]; then
  case "$scenario" in bad-api|open-attempts|engine-journal|failed-retention|rollback-backup-hook|*-rollback|migrated-api|migrated-external|missing-backup|killed-rollback-*|refused-rollback-stop) exit 1;; esac
else
  node "$folder/database.cjs" read || exit 1
fi
printf '"%s"' "\${installed#@usine/server@}"`,
    );
    writeFileSync(
      join(folder, "database.cjs"),
      `const { DatabaseSync } = require("node:sqlite");
const { writeFileSync } = require("node:fs");
const folder = process.env.folder;
const runtime = new DatabaseSync(folder + "/../runtime.sqlite");
if (process.argv[2] === "migrate") {
  runtime.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  runtime.exec("INSERT INTO configuration VALUES ('binding', 'new')");
  writeFileSync(folder + "/migrated", "binding");
  process.exit(0);
}
if (process.argv[2] === "write") {
  runtime.exec("INSERT INTO configuration VALUES ('settings', 'written after the rollback')");
  process.exit(0);
}
if (process.argv[2] === "finish") {
  runtime.exec("INSERT INTO transcript VALUES (1, 'last words'), (2, 'command started')");
  runtime.exec("UPDATE attempts SET state = 'finished' WHERE run = 1");
  process.exit(0);
}
if (process.argv[2] === "change-attempts") {
  runtime.exec("UPDATE attempts SET state = 'lost'");
  runtime.exec("DELETE FROM transcript");
  process.exit(0);
}
if (process.argv[2] === "change-journal") {
  runtime.exec("PRAGMA foreign_keys = OFF; DELETE FROM usine_attempts");
  process.exit(0);
}
if (process.argv[2] === "kinds") {
  const kinds = runtime.prepare("SELECT kind FROM configuration ORDER BY kind").all();
  console.log(kinds.map(({ kind }) => kind).join(","));
  runtime.close();
  process.exit(0);
}
if (process.argv[2] === "resume") {
  for (const { run } of runtime.prepare("SELECT run FROM attempts WHERE state = 'running'").all())
    console.log(run);
  process.exit(0);
}
if (runtime.prepare("SELECT kind FROM configuration WHERE kind != 'settings'").all().length) {
  process.exit(1);
}
runtime.close();`,
    );
    const script = join(folder, "run.sh");
    const recoverScript = join(folder, "recover.sh");
    const contents = `folder='${folder}'\nprevious=1.0.0\ntarget=2.0.0\nprefix='${prefix}'\nunit=${manager === "launchd" ? "gui/501/dev.usine" : "usine.service"}\nport=7331
unset SECONDS
SECONDS=0
echo "$$" > "$folder/helper.pid"
sleep() { echo "sleep $*" >> "$folder/commands"; SECONDS=$((SECONDS+$1)); }
${shutdown.startsWith("bootout-") ? liveServer : ""}
service_manager=${manager}
plist='/tmp/dev.usine.plist'
${manager === "launchd" ? launchdAdapter : ""}
${helper}`;
    writeFileSync(script, contents);
    writeFileSync(recoverScript, `mode=recover\n${contents}`);
    // The server writes this before it starts the helper.
    writeFileSync(
      join(folder, "result.json"),
      jsonKey({ previous: "1.0.0", target: "2.0.0", status: "installing" }),
    );
    // Found before a stub of it precedes it on the PATH: with `command -p -v`, a stub finds itself in
    // Bash 3.2 of macOS.
    const realPath = (name: string) =>
      spawnSync("bash", ["-c", `type -P ${name}`], {
        encoding: "utf8",
        timeout: 5_000,
      }).stdout.trim();
    const realTimeout = realPath("timeout");
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      // @effect-diagnostics-next-line processEnv:off -- Native command fixtures and test registration inspect the host environment synchronously
      PATH: `${executables}:${process.env.PATH}`,
      folder,
      scenario,
      shutdown,
      real_timeout: realTimeout,
    };
    if (externalBackups) {
      environment.USINE_UPGRADE_BACKUP_DIR = `${backupRoot}/`;
      environment.USINE_UPGRADE_BACKUP_KEEP = "2";
    }
    if (scenario === "invalid-retention") environment.USINE_UPGRADE_BACKUP_KEEP = "0";
    if (
      scenario === "backup-hook" ||
      scenario === "failed-backup-hook" ||
      scenario === "hung-backup-hook" ||
      scenario === "rollback-backup-hook"
    ) {
      const hook = join(executables, "backup-hook.sh");
      writeFileSync(
        hook,
        scenario === "backup-hook" || scenario === "rollback-backup-hook"
          ? '#!/bin/bash\nprintf "%s|%s|%s|%s|%s\\n" "$1" "$2" "$3" "$(cat "$folder/running")" "$(cat "$folder/result.json")" >> "$folder/hook.log"\n'
          : scenario === "hung-backup-hook"
            ? "#!/bin/bash\ntrap '' TERM\ncommand -p sleep 60\n"
            : "#!/bin/bash\necho 'remote upload failed' >&2\nexit 1\n",
      );
      chmodSync(hook, 0o700);
      environment.USINE_UPGRADE_BACKUP_HOOK = hook;
      environment.USINE_UPGRADE_BACKUP_KEEP = "1";
      mkdirSync(join(backupRoot, "backup.old00001"));
      if (scenario === "hung-backup-hook") {
        command(
          "timeout",
          `echo "timeout $*" >> "$folder/commands"\nif [ "$1" = -k ] && [ "$2" = 30s ] && [ "$3" = 15m ]; then\n  shift 3\n  exec "$real_timeout" -k 0.2s 0.2s "$@"\nfi\nexec "$real_timeout" "$@"`,
        );
      }
    }
    if (scenario === "hung-start") {
      command(
        "timeout",
        `if [ "$1" = 30s ] && [ "$(cat "$folder/installed")" = @usine/server@2.0.0 ]; then
  shift
  exec "$real_timeout" 0.2s "$@"
fi
exec "$real_timeout" "$@"`,
      );
    }
    if (scenario === "locked") {
      // Records whether the request for the lock still waits after 0.2 seconds: `timeout` then exits with
      // 124. The recovery runs last, so its status remains. The stub then shortens a bounded wait for the
      // lock. An unbounded one runs into the time limit of the helper.
      environment.real_flock = realPath("flock");
      command(
        "flock",
        `"$real_timeout" 0.2s "$real_flock" "$@"
echo "$?" > "$folder/lock-request"
if [ "$1" = -w ]; then
  shift 2
  set -- -w 0.2 "$@"
fi
exec "$real_flock" "$@"`,
      );
    }
    if (scenario === "killed-rollback-held-lock") {
      // Records the state of the lock just before the recovery requests it: status 1 means that another
      // process holds it. The holder releases the lock after any status, so that the test reports it.
      environment.real_flock = realPath("flock");
      command(
        "flock",
        `if [ -f "$folder/killed" ]; then
  "$real_flock" -n "$folder/helper.lock" true
  echo "$?" > "$folder/lock-probe"
fi
exec "$real_flock" "$@"`,
      );
    }
    if (scenario === "invalid-backup-hook") {
      environment.USINE_UPGRADE_BACKUP_HOOK = "relative/hook.sh";
    }
    if (scenario === "missing-backup-hook") {
      environment.USINE_UPGRADE_BACKUP_HOOK = join(executables, "does-not-exist.sh");
    }
    if (scenario === "non-executable-backup-hook") {
      const hook = join(executables, "non-exec-hook.sh");
      writeFileSync(hook, "#!/bin/bash\nexit 0\n");
      chmodSync(hook, 0o600);
      environment.USINE_UPGRADE_BACKUP_HOOK = hook;
    }
    const bash = (file: string, variables: NodeJS.ProcessEnv = {}) => {
      const [name, ...prefixed] =
        scenario === "locked"
          ? [realPath("flock"), join(folder, "helper.lock"), "bash", file]
          : ["bash", file];
      const result = spawnSync(name, prefixed, {
        cwd: root,
        env: { ...environment, ...variables },
        encoding: "utf8",
        timeout: helperTimeoutMs,
      });
      assert.ifError(result.error);
      return result;
    };
    const commandLog = () => readFileSync(join(folder, "commands"), "utf8");
    let stopPost = { failed: false, output: "", commands: "" };
    /** Runs the helper as its systemd unit does: `ExecStopPost` follows, however the helper ended. */
    const execute = () => {
      const result = bash(script);
      if (manager === "systemd") {
        const before = commandLog().length;
        const recovered = bash(recoverScript, {
          EXIT_STATUS: result.signal?.replace(/^SIG/u, "") ?? String(result.status),
        });
        stopPost = {
          failed: recovered.status !== 0,
          output: recovered.stdout + recovered.stderr,
          commands: commandLog().slice(before),
        };
      }
      return result;
    };
    const snapshots = () =>
      readdirSync(backupRoot).filter((name) => /^backup\.[A-Za-z0-9]{8}$/u.test(name));
    const created: string[] = [];
    let result = execute();
    if (scenario === "retention" || scenario === "external-retention") {
      for (let upgrade = 0; upgrade < 4; upgrade++) {
        if (upgrade > 0) result = execute();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        const current = result.stdout.match(/snapshot=(.*)/u)?.[1];
        assert(current !== undefined);
        created.push(current);
        const modified = DateTime.toDate(
          DateTime.makeUnsafe({ year: 2020, month: 1, day: upgrade + 1 }),
        );
        utimesSync(current, modified, modified);
      }
    }
    if (Option.isSome(journal)) {
      const restored = new DatabaseSync(join(storage, "runtime.sqlite"));
      restored.exec("DROP TABLE configuration; PRAGMA wal_checkpoint(TRUNCATE)");
      restored.close();
      copyFileSync(join(storage, "runtime.sqlite"), journal.value);
    }
    const retained = snapshots().map((name) => join(backupRoot, name));
    const snapshotPath = retained[0];
    return {
      failed: result.status !== 0,
      output: result.stdout + result.stderr,
      /** The unit's `ExecStopPost` after the last run of the helper. */
      stopPost,
      prefix,
      retained,
      databaseBytes,
      current: result.stdout.match(/upgrade backup previous=.*snapshot=(.*)/u)?.[1],
      created,
      operatorFiles: existsSync(join(backupRoot, "operator-files")),
      notes: existsSync(join(backupRoot, "backup.notes")),
      migrated: existsSync(join(folder, "migrated")),
      /** The exit status of the probe before the recovery of `killed-rollback-held-lock` requests the lock. */
      lockProbe: existsSync(join(folder, "lock-probe"))
        ? readFileSync(join(folder, "lock-probe"), "utf8").trim()
        : undefined,
      /** The exit status of `timeout` around the recovery's own request for the lock in `locked`. */
      lockRequest: existsSync(join(folder, "lock-request"))
        ? readFileSync(join(folder, "lock-request"), "utf8").trim()
        : undefined,
      configuration:
        scenario === "bad-backup" || Option.isSome(journal)
          ? []
          : query(join(storage, "runtime.sqlite"), "SELECT * FROM configuration ORDER BY kind"),
      attempts:
        scenario === "open-attempts"
          ? query(join(storage, "runtime.sqlite"), "SELECT * FROM attempts ORDER BY run")
          : undefined,
      transcript:
        scenario === "open-attempts"
          ? query(join(storage, "runtime.sqlite"), "SELECT * FROM transcript ORDER BY rowid")
          : undefined,
      /** The kinds of configuration that each start of the previous version found in its database. */
      previousStarts: existsSync(join(folder, "previous-starts"))
        ? readFileSync(join(folder, "previous-starts"), "utf8").trim().split("\n")
        : [],
      resumed: existsSync(join(folder, "resumed"))
        ? readFileSync(join(folder, "resumed"), "utf8").trim().split("\n")
        : [],
      durable: existsSync(join(storage, "durable.sqlite"))
        ? query(join(storage, "durable.sqlite"), "SELECT * FROM evidence")
        : undefined,
      snapshot:
        snapshotPath !== undefined && existsSync(join(snapshotPath, "runtime.sqlite"))
          ? {
              mode: statSync(join(snapshotPath, "runtime.sqlite")).mode & 0o777,
              configuration: query(
                join(snapshotPath, "runtime.sqlite"),
                "SELECT * FROM configuration",
              ),
            }
          : undefined,
      running: readFileSync(join(folder, "running"), "utf8").trim(),
      // @effect-diagnostics-next-line schemaSync:off -- The synchronous upgrade fixture returns the recorded result with its process output
      record: Schema.decodeSync(Schema.fromJsonString(UpgradeRecord))(
        readFileSync(join(folder, "result.json"), "utf8"),
      ),
      /** The version that a start must not run before the helper accepted it. */
      unaccepted: existsSync(join(folder, "unaccepted"))
        ? readFileSync(join(folder, "unaccepted"), "utf8").trim()
        : undefined,
      commands: commandLog(),
      hookLog: existsSync(join(folder, "hook.log"))
        ? readFileSync(join(folder, "hook.log"), "utf8").trim()
        : undefined,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(executables, { recursive: true, force: true });
  }
};

/** Returns how many seconds the helper waited on its simulated clock, from the commands it logged. */
export const secondsWaited = (commands: string) =>
  [...commands.matchAll(/^sleep (\d+)$/gmu)].reduce((total, [, delay]) => total + Number(delay), 0);

export const hasUpgradeTools =
  spawnSync(
    "bash",
    [
      "-c",
      'for executable in stat df find sort; do "$executable" --version >/dev/null 2>&1 || exit 1; done; command -v timeout >/dev/null && command -v flock >/dev/null',
    ],
    { stdio: "ignore", timeout: 5_000 },
  ).status === 0;
