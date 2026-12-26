#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: smoke-hermes-comment.sh IMAGE}
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
name="camera-path-hermes-smoke-$$-$RANDOM"
container="$name-app"
cleanup() {
  if [[ $? != 0 ]]; then docker logs "$container" 2>/dev/null || true; fi
  docker rm -f "$container" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker volume create "$name" >/dev/null
run=(--network none --read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 -v "$name:/data"
     -e CAMERA_PATH_AUTH_SECOND_FACTOR=off
     -e CAMERA_PATH_JWT_SECRET=disposable-smoke-signing-key-not-for-production)
docker run --rm "${run[@]}" "$image" alembic upgrade head
docker run --rm "${run[@]}" "$image" python -c '
import asyncio
from camera_path.auth_cli import editor_service
async def create():
    async with editor_service() as service:
        await service.create_editor("smoke@example.com", "disposable smoke password")
asyncio.run(create())'

# Use the actual image CMD and default user. No source/credential mounts or external network.
for mode in default enabled; do
  opt_in=()
  if [[ "$mode" == enabled ]]; then
    opt_in=(-e CAMERA_PATH_HERMES_COMMENT_ENABLED=true
            -e CAMERA_PATH_HERMES_COMMENT_PROVIDER=custom
            -e CAMERA_PATH_HERMES_COMMENT_API_MODE=chat_completions
            -e CAMERA_PATH_HERMES_COMMENT_MODEL=cp-image-smoke
            -e CAMERA_PATH_HERMES_COMMENT_BASE_URL=http://127.0.0.1:8081/v1
            -e CAMERA_PATH_HERMES_COMMENT_API_KEY=disposable-provider-key)
  fi
  docker run -d --name "$container" "${run[@]}" "${opt_in[@]}" "$image" >/dev/null
  docker exec -i "$container" python - "$mode" < "$script_dir/smoke-hermes-comment.py"
  docker stop --time 15 "$container" >/dev/null
  log=$(docker logs "$container" 2>&1)
  [[ "$log" == *'Application shutdown complete.'* ]]
  docker rm "$container" >/dev/null
done
