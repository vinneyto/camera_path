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
        const projects = "/api/v1/projects";
        let payload;
        if (request.url === projects) payload = {via: "container-smoke"};
        else if (request.url === `${projects}/smoke-scene`) {
          payload = {name: "Smoke scene", cover_version: "smoke-cover"};
        } else { response.writeHead(404).end(); return; }
        response.writeHead(200, {"content-type": "application/json"});
        response.end(JSON.stringify(payload));
      }).listen(8000, "0.0.0.0");' >/dev/null
    docker run -d --name "$container" --network "$name" -p 127.0.0.1::3000 \
      -e "CAMERA_PATH_BACKEND_URL=http://$proxy_target:8000" "$image" >/dev/null
    base="http://$(docker port "$container" 3000/tcp)"
    html=$(curl -fsS --retry 30 --retry-all-errors --retry-delay 1 --max-time 10 "$base/")
    [[ "$html" == *'>Projects</h1>'* ]]
    [[ "$html" =~ /_next/static/[^\"[:space:]]+\.js ]]
    curl -fsS "$base${BASH_REMATCH[0]}" -o /dev/null
    library=$(curl -fsS --max-time 10 "$base/library")
    [[ "$library" == *'>Library</h1>'* ]]
    scene=$(curl -fsS --max-time 10 -A TelegramBot "$base/projects/smoke-scene")
    [[ "$scene" == *'property="og:title" content="Smoke scene"'* ]]
    for path in /sift /sift/camera_path_sift.js /sift/camera_path_sift_bg.wasm; do
      status=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$base$path")
      if [[ "$status" != 404 ]]; then
        printf 'Expected 404 for %s, got %s\n' "$path" "$status" >&2
        exit 1
      fi
    done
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
