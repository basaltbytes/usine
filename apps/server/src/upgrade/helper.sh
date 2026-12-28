set -eu
umask 077

# Saves the status $1 with the reason $2. If it can't be saved, prints it and returns 1.
save_result() {
  local message=$2 json
  message=${message//\\/\\\\}
  message=${message//\"/\\\"}
  message=${message//$'\n'/\\n}
  message=${message//$'\r'/\\r}
  message=${message//$'\t'/\\t}
  json="\"previous\":\"$previous\",\"target\":\"$target\",\"status\":\"$1\""
  if [ "$1" != installing ] && [ "$1" != good ]; then json+=",\"reason\":\"$message\""; fi
  if [ "$1" = rolled-back ]; then json+=",\"failureStage\":\"$failure_stage\""; fi
  if ! printf '{%s}\n' "$json" > "$folder/result.tmp" || ! mv "$folder/result.tmp" "$folder/result.json"; then
    printf 'upgrade record previous=%s target=%s status=%s action=not-saved reason=%s\n' "$previous" "$target" "$1" "$message" >&2
    return 1
  fi
  printf 'upgrade previous=%s target=%s status=%s reason=%s\n' "$previous" "$target" "$1" "$message"
}

# Records the status $1 with the reason $2, and removes the mark of an earlier upgrade or of this one:
# the result says now what a start may do. Returns 1 if the result can't be saved.
record() {
  save_result "$1" "$2" || return 1
  if ! rm -f -- "$folder/unaccepted"; then
    printf 'upgrade record file=%s status=not-removed\n' "$folder/unaccepted" >&2
  fi
}

# Records a failure, for the reason $1, after which the target can still run or start by itself. The
# mark stays, so a restart after a crash touches no attempt. Returns 1 if the result can't be saved.
record_held() {
  save_result failed "$1" || return 1
  printf 'upgrade record target=%s mark=kept reason=target-not-accepted\n' "$target"
}

if [ "${service_manager-systemd}" = systemd ]; then
service_command=systemctl
service_state() {
  systemctl show --property=ActiveState --value "$unit"
}

service_stopped_reason() {
  local exit_code exit_status
  exit_code=$(systemctl show --property=ExecMainCode --value "$unit") || exit_code=unavailable
  exit_status=$(systemctl show --property=ExecMainStatus --value "$unit") || exit_status=unavailable
  case "$exit_code" in
    1) health_reason="The server service stopped during its health check (state=$state, exit status=$exit_status).";;
    2|3) health_reason="The server service stopped during its health check (state=$state, signal=$exit_status).";;
    *) health_reason="The server service stopped during its health check (state=$state, exit code=$exit_code, exit status=$exit_status).";;
  esac
  printf 'upgrade health-check version=%s reason=service-stopped state=%s exit_code=%s exit_status=%s\n' "$wanted" "$state" "$exit_code" "$exit_status"
}

start_server() {
  timeout 30s systemctl start "$unit"
}

# Returns 0 once the unit stopped, and 1 if no answer said so within the given number of seconds.
wait_until_stopped() {
  local deadline=$((SECONDS+$1))
  while true; do
    if ! state=$(service_state); then
      printf 'upgrade shutdown unit=%s reason=state-unavailable; asking again\n' "$unit"
    elif [ "$state" = inactive ] || [ "$state" = failed ]; then
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then return 1; fi
    sleep 1
  done
}

# Sends the signal $1. Asks for the server's process for at most $2 seconds.
signal_server() {
  local deadline=$((SECONDS+$2))
  until main_pid=$(systemctl show --property=MainPID --value "$unit"); do
    printf 'upgrade shutdown unit=%s reason=pid-unavailable; asking again\n' "$unit"
    if [ "$SECONDS" -ge "$deadline" ]; then return 1; fi
    sleep 1
  done
  if [ "$main_pid" -gt 0 ] && ! kill "-$1" "$main_pid"; then
    printf 'upgrade shutdown unit=%s pid=%s signal=%s failed; checking unit state\n' "$unit" "$main_pid" "$1"
  fi
}

# Sends one signal, so that the server finishes its handover in the given time. The second signal
# skips the rest of the handover.
stop_server() {
  local limit=$1
  systemctl stop --no-block "$unit" || return 1
  if wait_until_stopped "$limit"; then return 0; fi
  printf 'upgrade shutdown unit=%s reason=handover-exceeded limit_seconds=%s\n' "$unit" "$limit"
  signal_server TERM 60 || return 1
  if wait_until_stopped 60; then return 0; fi
  signal_server KILL 5 || return 1
  wait_until_stopped 5
}

fi

healthy() {
  local wanted=$1 check=$2 token started=$SECONDS deadline=$((SECONDS+180)) remaining request_timeout readiness
  if [ "$check" = ready ]; then
    health_reason='The new server did not become ready within three minutes.'
  else
    health_reason='The server did not report the expected version within three minutes.'
  fi
  while [ "$SECONDS" -lt "$deadline" ]; do
    remaining=$((deadline-SECONDS))
    if [ "$remaining" -le 0 ]; then break; fi
    request_timeout=2
    if [ "$remaining" -lt "$request_timeout" ]; then request_timeout=$remaining; fi
    actual=
    if token=$(cat "$folder/../admin-token") && [[ "$token" =~ ^[A-Za-z0-9_-]{43}$ ]]; then
      actual=$(printf 'Authorization: Bearer %s\n' "$token" |
        curl --silent --fail --max-time "$request_timeout" --header @- "${api_url-http://127.0.0.1:$port}/api/version") || actual=
    else
      printf 'upgrade health-check version=%s elapsed_seconds=%s reason=admin-token-unavailable\n' "$wanted" "$((SECONDS-started))"
    fi
    if [ "$actual" = "\"$wanted\"" ]; then
      if [ "$check" = version ]; then return 0; fi
      remaining=$((deadline-SECONDS))
      if [ "$remaining" -le 0 ]; then break; fi
      if [ "$remaining" -lt "$request_timeout" ]; then request_timeout=$remaining; fi
      readiness=$(curl --silent --max-time "$request_timeout" --output /dev/null \
        --write-out '%{http_code}' "${api_url-http://127.0.0.1:$port}/api/ready") || readiness=unavailable
      printf 'upgrade health-check version=%s check=ready status=%s elapsed_seconds=%s\n' \
        "$wanted" "$readiness" "$((SECONDS-started))"
      if [ "$readiness" = 200 ] && [ "$SECONDS" -le "$deadline" ]; then return 0; fi
    fi
    if ! state=$(service_state); then
      health_reason='Could not inspect the server service during its health check. Check the upgrade service output.'
      return 1
    fi
    if [ "$state" = failed ] || [ "$state" = inactive ]; then
      service_stopped_reason
      return 1
    fi
    remaining=$((deadline-SECONDS))
    if [ "$remaining" -le 0 ]; then break; fi
    if [ "$remaining" -gt 3 ]; then remaining=3; fi
    sleep "$remaining"
  done
  printf 'upgrade health-check version=%s reason=deadline-exceeded elapsed_seconds=%s\n' "$wanted" "$((SECONDS-started))"
  return 1
}

prepare_backup() {
  backup_root=${USINE_UPGRADE_BACKUP_DIR-$folder}
  backup_keep=${USINE_UPGRADE_BACKUP_KEEP-3}
  backup_hook=${USINE_UPGRADE_BACKUP_HOOK-}
  if [[ ! "$backup_keep" =~ ^[1-9][0-9]{0,8}$ ]]; then
    backup_reason='USINE_UPGRADE_BACKUP_KEEP must be an integer between 1 and 999999999; the server and packages were not changed.'
    return 1
  fi
  if [[ "$backup_root" != /* ]]; then
    backup_reason='USINE_UPGRADE_BACKUP_DIR must be an absolute path; the server and packages were not changed.'
    return 1
  fi
  if [ -n "$backup_hook" ]; then
    if [[ "$backup_hook" != /* ]]; then
      backup_reason='USINE_UPGRADE_BACKUP_HOOK must be an absolute path; the server and packages were not changed.'
      return 1
    fi
    if [ ! -f "$backup_hook" ] || [ ! -x "$backup_hook" ]; then
      backup_reason="USINE_UPGRADE_BACKUP_HOOK ($backup_hook) must be an executable file; the server and packages were not changed."
      return 1
    fi
  fi
  mkdir -p -- "$backup_root" || return 1
  backup_root=$(cd -- "$backup_root" && pwd -P) || return 1
  local database size=0 bytes available required space_folder
  for database in runtime.sqlite runtime.sqlite-wal; do
    if [ -f "$folder/../$database" ]; then
      bytes=$(stat -c %s -- "$folder/../$database") || return 1
      size=$((size+bytes))
    fi
  done
  required=$((size*2))
  for space_folder in "$backup_root" "$folder"; do
    available=$(df -B1 --output=avail -- "$space_folder") || return 1
    available=${available##*$'\n'}
    available=${available//[[:space:]]/}
    [[ "$available" =~ ^[0-9]+$ ]] || return 1
    printf 'upgrade backup-space folder=%s required_bytes=%s available_bytes=%s\n' "$space_folder" "$required" "$available"
    if [ "$available" -lt "$required" ]; then
      backup_reason="Insufficient free disk space in $space_folder. Clean this folder before retrying; the server and packages were not changed."
      return 1
    fi
  done
}

run_backup_hook() {
  if [ -z "${backup_hook-}" ]; then return 0; fi
  printf 'upgrade backup-hook hook=%s snapshot=%s previous=%s target=%s status=started\n' \
    "$backup_hook" "$snapshot" "$previous" "$target"
  if timeout -k 30s 15m "$backup_hook" "$snapshot" "$previous" "$target"; then
    printf 'upgrade backup-hook hook=%s snapshot=%s status=complete\n' "$backup_hook" "$snapshot"
    return 0
  fi
  printf 'upgrade backup-hook hook=%s snapshot=%s status=failed; check the upgrade service output and archive the backup manually\n' \
    "$backup_hook" "$snapshot" >&2
  return 1
}

prune_backups() {
  local backup retained=1 failed=0
  find "$backup_root" -mindepth 1 -maxdepth 1 -type d -name 'backup.????????' \
    -printf '%T@ %p\0' > "$folder/backups.list" || return 1
  sort -z -nr -o "$folder/backups.list" "$folder/backups.list" || return 1
  while IFS= read -r -d '' backup; do
    backup=${backup#* }
    if [ "$backup" = "$snapshot" ]; then continue; fi
    if [ "$retained" -lt "$backup_keep" ]; then
      retained=$((retained+1))
      continue
    fi
    if rm -rf -- "$backup"; then
      printf 'upgrade backup-prune snapshot=%s status=removed\n' "$backup"
    else
      failed=1
      printf 'upgrade backup-prune snapshot=%s status=failed\n' "$backup" >&2
    fi
  done < "$folder/backups.list"
  rm -f "$folder/backups.list" || return 1
  if [ "$failed" -ne 0 ]; then return 1; fi
  printf 'upgrade backup-prune folder=%s keep=%s current=%s status=complete\n' "$backup_root" "$backup_keep" "$snapshot"
}

backup_data() {
  snapshot=$(mktemp -d "${backup_root%/}/backup.XXXXXXXX") || return 1
  printf 'upgrade backup previous=%s target=%s snapshot=%s\n' "$previous" "$target" "$snapshot"
  (cd "$folder/../.." && timeout 5m node "$prefix/lib/node_modules/@usine/server/dist/main.js" backup "$snapshot/runtime.sqlite") || return 1
}

restore_data() {
  local restore
  recovery_reason="Rollback failed: could not restore the databases. The service is stopped. Check the upgrade service output and restore the backup in $snapshot."
  printf 'upgrade restore previous=%s snapshot=%s\n' "$previous" "$snapshot"
  restore=$(mktemp -d "$folder/restore.XXXXXXXX") || return 1
  cp "$snapshot/runtime.sqlite" "$restore/runtime.sqlite" || return 1
  rm -f "$folder/../runtime.sqlite-wal" "$folder/../runtime.sqlite-shm" || return 1
  mv "$restore/runtime.sqlite" "$folder/../runtime.sqlite" || return 1
  rmdir "$restore" || return 1
  rm -f "$folder/restore-pending" || return 1
  recovery_reason=
  printf 'upgrade restore previous=%s status=complete snapshot=%s\n' "$previous" "$snapshot"
}

npm_install() {
  local step=$1 version=$2 destination=$3 attempt output exit_code
  shift 3
  for ((attempt=1; attempt<=3; attempt++)); do
    printf 'upgrade %s version=%s attempt=%s\n' "$step" "$version" "$attempt"
    if timeout 5m npm install --global --prefix "$destination" "@usine/server@$version" "$@" > "$folder/$step.log" 2>&1; then
      cat "$folder/$step.log"
      return 0
    else
      exit_code=$?
    fi
    output=$(< "$folder/$step.log")
    printf '%s\n' "$output"
    if [ "$exit_code" -eq 124 ] || [ "$attempt" -eq 3 ] || \
      [[ ! "$output" =~ npm[[:space:]]+(ERR!|error)[[:space:]]+code[[:space:]]+(ETARGET|E404)($|[[:space:]]) ]]; then
      printf 'upgrade %s failed version=%s attempt=%s exit_code=%s\n' "$step" "$version" "$attempt" "$exit_code"
      return 1
    fi
    printf 'upgrade %s retry version=%s attempt=%s delay_seconds=60\n' "$step" "$version" "$attempt"
    sleep 60
  done
}

# Fills the npm cache with the version's dependency tree by installing it into a throwaway prefix.
download_version() {
  local download="$folder/download" status=0
  rm -rf -- "$download" || return 1
  mkdir -- "$download" || return 1
  npm_install download "$1" "$download" --ignore-scripts --no-audit || status=1
  if ! rm -rf -- "$download"; then
    printf 'upgrade download cleanup folder=%s status=failed\n' "$download" >&2
  fi
  if [ "$status" -eq 0 ]; then printf 'upgrade download version=%s status=complete\n' "$1"; fi
  return "$status"
}

install_version() {
  local version=$1
  shift
  npm_install install "$version" "$prefix" "$@"
}

installed_version() {
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' \
    "$prefix/lib/node_modules/@usine/server/package.json"
}

restore_previous() {
  if [ "$failure_stage" = install ] && [ "$(installed_version)" = "$previous" ]; then
    recovery_status=failed
    printf 'upgrade recovery version=%s action=restart reason=previous-version-still-installed\n' "$previous"
    return 0
  fi
  if install_version "$previous"; then return 0; fi
  if [ "$(installed_version)" = "$previous" ]; then
    recovery_status=failed
    printf 'upgrade recovery version=%s action=restart reason=rollback-install-failed\n' "$previous"
    return 0
  fi
  return 1
}

# Replaces the copy that proved that a backup works with one of the stopped server's database.
final_backup() {
  local copy="$snapshot/final.sqlite"
  printf 'upgrade backup-final previous=%s target=%s snapshot=%s\n' "$previous" "$target" "$snapshot"
  (cd "$folder/../.." && timeout 5m node "$prefix/lib/node_modules/@usine/server/dist/main.js" backup "$copy") || return 1
  mv -f "$copy" "$snapshot/runtime.sqlite" || return 1
}

# Marks the target before it is installed. A start of it touches no attempt while the mark is there,
# also when this script was killed before it recorded a result.
mark_unaccepted() {
  printf '%s\n' "$target" > "$folder/unaccepted.tmp" || return 1
  mv -f "$folder/unaccepted.tmp" "$folder/unaccepted"
}

# Names the copy that a rollback restores. Saved before the installation, so that a rollback on a full
# disk only renames the file.
save_restore_plan() {
  printf '%s\n' "$snapshot" > "$folder/restore-plan"
}

# Lets `recover` finish this rollback if it is killed.
mark_restore_pending() {
  mv -f "$folder/restore-plan" "$folder/restore-pending"
}

# Records a rollback that can't finish, for the reason $1. The database can still be the one of the
# rejected version, so nothing starts, and the operator gets the remaining steps.
withhold_start() {
  local message="$1. No version was started. Stop $unit if it still runs, reinstall version $previous, restore the backup in $snapshot, and start $unit."
  printf 'upgrade recovery previous=%s target=%s action=none snapshot=%s reason=%s\n' "$previous" "$target" "$snapshot" "$message" >&2
  record_held "$message"
}

# Ends a failed rollback, for the reason $1, with the server stopped. The exit status tells `recover`
# to start nothing, also when the record can't be saved.
end_stopped() {
  record failed "$1" || true
  exit "$stopped_status"
}

# Ends an upgrade that changed no package, for the reason $1, with the previous version running.
end_unchanged() {
  if start_server || [ "$(service_state)" = active ]; then
    record failed "$1. The previous version runs again and no package was changed. Check the upgrade service output."
  else
    record failed "$1, and could not start it again. No package was changed. Start it manually and check the upgrade service output."
  fi
  exit 1
}

# Starts the server after an upgrade that ended without a result. systemd runs this once the
# processes of the upgrade are gone. The mark of the target stays, also when the recovery fails, so a
# target that the upgrade didn't accept touches no attempt.
recover() {
  if ! grep -q '"status":"installing"' "$folder/result.json"; then
    printf 'upgrade recovery unit=%s previous=%s target=%s action=none reason=result-recorded\n' "$unit" "$previous" "$target"
    return 0
  fi
  # systemd passes the exit status of the upgrade.
  if [ "${EXIT_STATUS-}" = "$stopped_status" ]; then
    printf 'upgrade recovery unit=%s previous=%s target=%s action=none reason=left-stopped; follow the reason of the record that was not saved\n' "$unit" "$previous" "$target" >&2
    return 0
  fi
  if [ -f "$folder/restore-pending" ]; then
    snapshot=$(< "$folder/restore-pending")
    # A server that still runs has the database open.
    if ! stop_server "$rejected_seconds"; then
      withhold_start "The rollback was interrupted, and systemd didn't confirm that the server stopped"
      return 1
    fi
    if ! restore_data; then
      record_held "$recovery_reason"
      return 1
    fi
  fi
  # systemd keeps the queued start until a server that still stops has exited.
  if ! systemctl start --no-block "$unit"; then
    printf 'upgrade recovery previous=%s target=%s action=start status=failed; start %s manually\n' "$previous" "$target" "$unit" >&2
    return 1
  fi
  printf 'upgrade recovery previous=%s target=%s action=start reason=helper-stopped\n' "$previous" "$target"
}

# The time of the server's handover and of the shutdown after it.
handover_seconds=390
# A server that the helper didn't accept touched no attempt, so it has nothing to hand over.
rejected_seconds=60
# The exit status of an upgrade that decided to leave the server stopped.
stopped_status=90
# How long `recover` waits for the lock. A process of the killed helper can hold it for a moment, and
# nothing starts the server after `recover`. TimeoutStopSec of the unit includes this time.
lock_seconds=30

# The lock is outside node_modules and survives replacement of the package.
exec 9> "$folder/helper.lock"
lock_wait=(-n)
if [ "${mode-upgrade}" = recover ]; then lock_wait=(-w "$lock_seconds"); fi
if flock "${lock_wait[@]}" 9; then :; else
  lock_status=$?
  if [ "$lock_status" -eq 1 ]; then
    printf 'upgrade %s unit=%s previous=%s target=%s action=none reason=lock-held\n' "${mode-upgrade}" "$unit" "$previous" "$target"
    exit 0
  fi
  printf 'upgrade %s unit=%s previous=%s target=%s action=none reason=lock-failed exit_status=%s\n' "${mode-upgrade}" "$unit" "$previous" "$target" "$lock_status" >&2
  exit 1
fi
if [ "${mode-upgrade}" = recover ]; then
  recover
  exit 0
fi
record installing ''
if [ -f "$folder/restore-pending" ]; then
  rm -f "$folder/restore-pending"
  printf 'upgrade restore-pending unit=%s previous=%s target=%s action=removed reason=new-upgrade\n' "$unit" "$previous" "$target"
fi
backup_reason='Could not prepare database backups; the server and packages were not changed. Check the upgrade service output.'
if ! prepare_backup; then
  record failed "$backup_reason"
  exit 1
fi
if ! download_version "$target"; then
  record failed 'Could not download the target version; the server and packages were not changed. Check the upgrade service output.'
  exit 1
fi
if ! backup_data; then
  record failed 'Could not back up the databases; the server and packages were not changed. Check the upgrade service output.'
  exit 1
fi
if ! stop_server "$handover_seconds"; then
  end_unchanged 'Could not stop the server'
fi
if ! final_backup; then
  end_unchanged 'Could not back up the databases of the stopped server'
fi
if ! mark_unaccepted || ! save_restore_plan; then
  end_unchanged 'Could not save how to recover the server'
fi
reason='The package could not be installed.'
failure_stage=install
if install_version "$target" --prefer-offline --no-audit; then
  failure_stage=health-check
  if start_server; then
    if healthy "$target" ready; then
      # The new server resumes the attempts once it reads this record.
      record good ''
      run_backup_hook || true
      if ! prune_backups; then
        printf 'upgrade backup-prune folder=%s status=failed; check the upgrade service output and remove old backups manually\n' "$backup_root" >&2
      fi
      exit 0
    fi
    reason=$health_reason
  else
    start_status=$?
    reason="The new server service could not be started ($service_command exit status=$start_status). Check the upgrade service output."
  fi
fi
printf 'upgrade rollback previous=%s target=%s failure_stage=%s reason=%s\n' "$previous" "$target" "$failure_stage" "$reason"
recovery_status=rolled-back
recovery_reason=
if ! mark_restore_pending; then
  # Without the file, a killed rollback could start the previous version on the rejected version's database.
  if ! stop_server "$rejected_seconds"; then
    printf 'upgrade shutdown unit=%s status=failed; stop it manually\n' "$unit" >&2
  fi
  withhold_start 'Rollback failed: could not save which backup to restore' || true
  exit "$stopped_status"
fi
if stop_server "$rejected_seconds" && restore_previous && restore_data && start_server && healthy "$previous" version; then
  record "$recovery_status" "$reason"
  if [ "$recovery_status" = failed ]; then exit 1; fi
else
  if ! stop_server "$rejected_seconds"; then
    record_held 'Rollback failed and the service could not be stopped. Stop it manually and check the upgrade service output.' || true
    exit "$stopped_status"
  fi
  if [ -n "$recovery_reason" ]; then end_stopped "$recovery_reason"; fi
  installed=$(installed_version) || installed=
  case "$installed" in
    "$previous"|"$target") end_stopped 'Rollback failed. Check the upgrade service output.';;
    *) end_stopped 'Rollback failed. Check the upgrade service output and reinstall the previous version.';;
  esac
fi
