#!/bin/sh
# Starts a container of a foreign image the way the executor starts an attempt
# container (detached, init as PID 1, commands through `exec -i ... sh -c`),
# with the tool tree mounted read-only instead of baked into the image.
#   sh mounted-start.sh rust:slim 'cargo --version'
set -eu
image=$1
own_tool=${2:-true}
volume=${TOOLS_VOLUME:-usine-probe-tools}
name=usine-probe-mounted
seed=$(mktemp -d)
printf '{"seeded":true}\n' > "$seed/.claude.json"
image_path=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image" | sed -n 's/^PATH=//p')
docker rm -f "$name" >/dev/null 2>&1 || true
docker run --detach --name "$name" --network none --cpus 4 --memory 4g \
  --user 1000:1000 --tmpfs /home/usine:uid=1000,gid=1000,mode=0700,exec \
  --env HOME=/home/usine --env "PATH=/opt/usine/bin:$image_path" --env DISABLE_AUTOUPDATER=1 \
  --volume "$volume":/opt/usine:ro \
  --mount "type=bind,source=$seed/.claude.json,destination=/usr/local/share/usine/seed/.claude.json,readonly" \
  --entrypoint /opt/usine/bin/tini "$image" \
  -- /opt/usine/libexec/usine-container-init sleep infinity >/dev/null
run() { printf '%s => ' "$1"; docker exec -i "$name" sh -c "$1" 2>&1 | head -n 1; }
run 'cat /proc/1/comm'
run 'exec node -e "console.log(process.version)"'
run 'claude --version'
run 'codex --version'
run 'opencode --version'
run 'cat "$HOME/.claude.json"'
run "$own_tool"
docker rm -f "$name" >/dev/null
rm -rf "$seed"
