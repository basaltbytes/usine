#!/bin/sh
# Copies the tools of the attempt image into one tree in a Docker volume, which
# the other probes mount read-only at /opt/usine.
#   sh extract-tools.sh ghcr.io/basaltbytes/usine-worker:<tag>
set -eu
image=$1
volume=${TOOLS_VOLUME:-usine-probe-tools}
docker volume create "$volume" >/dev/null
docker run --rm --user 0 --volume "$volume":/opt/usine --entrypoint bash "$image" -c '
set -eu
mkdir -p /opt/usine/bin /opt/usine/lib /opt/usine/libexec
cp -a /usr/bin/node /usr/bin/gh /usr/bin/tini /opt/usine/bin/
cp -a /usr/lib/node_modules /opt/usine/lib/node_modules
cp -a /usr/local/lib/usine-launchers /opt/usine/lib/usine-launchers
cp -a /usr/local/bin/usine-container-init /opt/usine/libexec/
# The relative links that npm made in /usr/bin also resolve under /opt/usine/bin.
for link in npm npx corepack pnpm pnpx claude codex balade; do
  ln -s "$(readlink /usr/bin/$link)" /opt/usine/bin/$link
done
ln -s ../lib/usine-launchers/node_modules/.bin/opencode /opt/usine/bin/opencode
cp -a /home/usine/.cache/node /opt/usine/corepack-cache
du -sh /opt/usine
'
