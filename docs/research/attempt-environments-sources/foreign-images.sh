#!/bin/sh
# Runs in-container.sh in each image given as an argument, as uid 1000 with an
# empty home on a tmpfs, no network, and the tool volume mounted read-only.
#   sh foreign-images.sh rust:slim python:3-slim debian:11-slim ubuntu:24.04 alpine golang
set -eu
here=$(cd "$(dirname "$0")" && pwd)
volume=${TOOLS_VOLUME:-usine-probe-tools}
for image in "$@"; do
  printf '\n## %s\n' "$image"
  docker run --rm --network none --cpus 4 --memory 4g --user 1000:1000 \
    --tmpfs /home/probe:uid=1000,gid=1000,mode=0700,exec \
    --env HOME=/home/probe \
    --volume "$volume":/opt/usine:ro --volume "$here/in-container.sh":/in-container.sh:ro \
    --entrypoint sh "$image" /in-container.sh
done
