#!/bin/sh
# Runs `devcontainer build` for one config folder on a machine whose only route
# out is the logging proxy, and prints the hosts that the build contacted.
#   sh build-probe.sh <config folder> <allow-all|allowlist> [client-proxy|no-client-proxy] [daemon flags...]
# ALLOWLIST is the path of infra/hetzner/gateway/egress-allowlist.
# NODE_IMAGE is a local image with Node.js, which runs the proxy.
# STORE names a volume for the probe daemon's storage; without it each run
# starts with an empty daemon. The build cache is emptied before each build, so
# every RUN step runs and the base image is pulled again.
# With client-proxy (the default), the Docker client configuration passes the
# proxy to the RUN steps of a build; no-client-proxy leaves them without one.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
config=$1
mode=$2
client=${3:-client-proxy}
[ "$#" -ge 3 ] && shift 3 || shift 2
name=$(basename "$config")
run="$name.$mode.$client${1:+.$(printf '%s' "$*" | tr -c 'a-z0-9' '-')}"
log="$here/logs/$run.proxy.jsonl"
out="$here/logs/$run.build.log"
: "${ALLOWLIST:?Set ALLOWLIST to the egress allowlist file}"
: "${NODE_IMAGE:?Set NODE_IMAGE to a local image with Node.js}"
network=usine-probe-internal
mkdir -p "$here/logs"
: > "$log"
cleanup() {
  docker rm -fv usine-probe-builder usine-probe-proxy >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
cleanup
trap cleanup EXIT
docker network create --internal "$network" >/dev/null
set -- "$@"
if [ "$mode" = allowlist ]; then proxy_args="/allowlist"; else proxy_args=""; fi
docker run --detach --name usine-probe-proxy --cpus 1 \
  --volume "$here/proxy.mjs":/proxy.mjs:ro --volume "$here/logs":/logs \
  --volume "$ALLOWLIST":/allowlist:ro \
  --entrypoint node "$NODE_IMAGE" /proxy.mjs 3128 "/logs/$(basename "$log")" $proxy_args >/dev/null
docker network connect "$network" usine-probe-proxy
proxy_ip=$(docker inspect --format "{{(index .NetworkSettings.Networks \"$network\").IPAddress}}" usine-probe-proxy)
proxy="http://$proxy_ip:3128"
# The daemon gets the proxy for its pulls, as the drop-in of a Docker worker behind the gateway does.
docker run --detach --privileged --name usine-probe-builder --cpus 4 --memory 7g \
  --network "$network" \
  --env HTTP_PROXY="$proxy" --env HTTPS_PROXY="$proxy" --env NO_PROXY=localhost,127.0.0.1 \
  --volume "$here/configs":/configs:ro \
  ${STORE:+--volume "$STORE":/var/lib/docker} \
  usine-probe-builder "$@" >/dev/null
tries=0
until docker exec usine-probe-builder docker info >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'The probe daemon did not start' >&2; docker logs usine-probe-builder | tail -n 20 >&2; exit 1; }
  sleep 1
done
if [ "$client" = client-proxy ]; then
  docker exec usine-probe-builder sh -c "mkdir -p /root/.docker && printf '%s' '{\"proxies\":{\"default\":{\"httpProxy\":\"$proxy\",\"httpsProxy\":\"$proxy\",\"noProxy\":\"localhost,127.0.0.1\"}}}' > /root/.docker/config.json"
fi
docker exec usine-probe-builder docker builder prune --all --force >/dev/null 2>&1 || true
started=$(date +%s)
status=0
docker exec usine-probe-builder sh -c "cp -R /configs/$name /work && cd /work && git init -q . && devcontainer build --workspace-folder /work --image-name probe:$name" > "$out" 2>&1 || status=$?
finished=$(date +%s)
size=$(docker exec usine-probe-builder docker image inspect --format "{{.Size}}" "probe:$name" 2>/dev/null) || size=none
printf 'run=%s exit=%s seconds=%s image-bytes=%s\n' "$run" "$status" "$((finished - started))" "$size"
node "$here/summarize.mjs" "$log"
