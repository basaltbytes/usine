service_command=launchctl

launchd_print() {
  local status
  if timeout 30s launchctl print "$unit" > "$folder/launchd-state.log" 2>&1; then return 0; else status=$?; fi
  if [ "$status" -eq 113 ]; then return 113; fi
  cat "$folder/launchd-state.log" >&2
  return 1
}

service_state() {
  local status
  if launchd_print; then
    if grep -q 'state = running' "$folder/launchd-state.log"; then
      echo active
    elif grep -Eq 'state = (waiting|not running)' "$folder/launchd-state.log"; then
      echo inactive
    elif grep -Eq 'last (exit code|terminating signal) = ' "$folder/launchd-state.log"; then
      echo failed
    else
      echo activating
    fi
  else
    status=$?
    if [ "$status" -eq 113 ]; then echo inactive; else return 1; fi
  fi
}

service_stopped_reason() {
  local exit_status signal
  exit_status=$(awk '/^[[:space:]]*last exit code = / { print $5; exit }' "$folder/launchd-state.log")
  signal=$(awk '/^[[:space:]]*last terminating signal = / { sub(/^[[:space:]]*last terminating signal = /, ""); print; exit }' "$folder/launchd-state.log")
  if [ -n "$signal" ]; then
    health_reason="The server service stopped during its health check (state=$state, signal=$signal)."
  else
    exit_status=${exit_status:-unavailable}
    health_reason="The server service stopped during its health check (state=$state, exit status=$exit_status)."
  fi
  printf 'upgrade health-check version=%s reason=service-stopped state=%s exit_status=%s signal=%s\n' "$wanted" "$state" "$exit_status" "$signal"
}

start_server() {
  timeout 30s launchctl bootstrap "${unit%/*}" "$plist" || return $?
  timeout 30s launchctl kickstart "$unit"
}

# Returns 0 once the process exited, and 1 if it still runs after the given number of seconds.
wait_until_exited() {
  local deadline=$((SECONDS+$2))
  while kill -0 "$1" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then return 1; fi
    sleep 1
  done
}

# Sends one signal, so that the server finishes its handover in the given time. The second signal
# skips the rest of the handover.
stop_server() {
  local limit=$1 status=0 main_pid started=$SECONDS
  if launchd_print; then
    main_pid=$(awk '/^[[:space:]]*pid = [0-9]+$/ { print $3; exit }' "$folder/launchd-state.log")
  else
    status=$?
    if [ "$status" -eq 113 ]; then return 0; else return 1; fi
  fi
  timeout "$limit" launchctl bootout "$unit" || status=$?
  # launchctl reports 36 (operation in progress) when the process outlives its own wait.
  case "$status" in 0|36|124) ;; *) return 1;; esac
  if [ -z "$main_pid" ]; then [ "$status" -eq 0 ]; return; fi
  if wait_until_exited "$main_pid" "$((limit-(SECONDS-started)))"; then return 0; fi
  printf 'upgrade shutdown unit=%s reason=handover-exceeded limit_seconds=%s\n' "$unit" "$limit"
  kill -TERM "$main_pid" 2>/dev/null || true
  if wait_until_exited "$main_pid" 60; then return 0; fi
  kill -KILL "$main_pid" 2>/dev/null || true
  wait_until_exited "$main_pid" 5
}
