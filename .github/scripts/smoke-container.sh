#!/usr/bin/env bash
set -euo pipefail

service=${1:?Usage: smoke-container.sh frontend|backend IMAGE}
image=${2:?Usage: smoke-container.sh frontend|backend IMAGE}
scratch=$(mktemp -d)
name="camera-path-smoke-${scratch##*.}"
container="$name-app"
proxy_target="$name-target"

cleanup() {
  if [[ $? != 0 ]]; then
    docker logs "$container" 2>/dev/null || true
    docker logs "$proxy_target" 2>/dev/null || true
  fi
  docker rm -f "$container" "$proxy_target" >/dev/null 2>&1 || true
  if [[ "$service" == frontend ]]; then
    docker network rm "$name" >/dev/null 2>&1 || true
  elif [[ "$service" == backend ]]; then
    docker volume rm "$name" >/dev/null 2>&1 || true
  fi
  rmdir "$scratch"
}
trap cleanup EXIT

case "$service" in
  frontend)
    docker network create "$name" >/dev/null
    docker run -d --name "$proxy_target" --network "$name" --entrypoint node "$image" -e '
      require("node:http").createServer((request, response) => {
        if (request.url !== "/api/v1/projects") { response.writeHead(404).end(); return; }
        response.writeHead(200, {"content-type": "application/json"});
        response.end(JSON.stringify({via: "container-smoke"}));
      }).listen(8000, "0.0.0.0");' >/dev/null
    docker run -d --name "$container" --network "$name" -p 127.0.0.1::3000 \
      -e "CAMERA_PATH_BACKEND_URL=http://$proxy_target:8000" "$image" >/dev/null
    base="http://$(docker port "$container" 3000/tcp)"
    html=$(curl -fsS --retry 30 --retry-all-errors --retry-delay 1 --max-time 10 "$base/")
    [[ "$html" =~ /_next/static/[^\"[:space:]]+\.js ]]
    curl -fsS "$base${BASH_REMATCH[0]}" -o /dev/null
    curl -fsS "$base/sift/camera_path_sift.js" -o /dev/null
    [[ $(curl -fsS --range 0-3 "$base/sift/camera_path_sift_bg.wasm" | od -An -v -tx1 | xargs) == '00 61 73 6d' ]]
    [[ $(curl -fsS "$base/api/v1/projects") == '{"via":"container-smoke"}' ]]
    ;;
  backend)
    docker volume create "$name" >/dev/null
    docker run --rm -v "$name:/data" "$image" alembic upgrade head
    docker run --rm -v "$name:/data" "$image" test -s /data/camera_path.sqlite3
    docker run -d --name "$container" -p 127.0.0.1::8000 -v "$name:/data" \
      -e CAMERA_PATH_AUTH_SECOND_FACTOR=off "$image" >/dev/null
    base="http://$(docker port "$container" 8000/tcp)"
    [[ $(curl -fsS --retry 30 --retry-all-errors --retry-delay 1 --max-time 10 "$base/health") == '{"status":"ok"}' ]]
    [[ $(curl -fsS "$base/api/v1/projects") == '[]' ]]
    ;;
  *)
    echo "Unknown service: $service" >&2
    exit 2
    ;;
esac
