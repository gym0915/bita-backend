#!/bin/sh
# Run from the backend checkout on the Mac. Preview unless --apply is explicit.
set -eu
case "$#:${1-}" in 0:) mode=preview ;; 1:--apply) mode=apply ;; *) exit 2 ;; esac
cd "$(dirname "$0")/.."
ssh -T bita "MODE=$mode; "'set -eu
cd /opt/bita-staging
api=bita-staging-api-1
worker=bita-staging-worker-1
image=$(docker inspect -f "{{.Image}}" "$api")
for c in "$api" "$worker"; do
  test "$(docker inspect -f "{{index .Config.Labels \"com.docker.compose.project\"}}" "$c")" = bita-staging
  test "$(docker inspect -f "{{.State.Running}}" "$c")" = true
done
set -- staging
if [ "$MODE" = apply ]; then
  trap "docker start $api $worker >/dev/null" EXIT
  docker stop "$api" "$worker" >/dev/null
  set -- staging --apply
fi
docker run --rm -i --network bita_default --env-file .env.staging --entrypoint node "$image" --input-type=module - "$@"' <scripts/reset-meal-data.mjs
