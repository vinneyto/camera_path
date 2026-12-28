# Production frontend browser smoke (#491)

The `Build frontend (amd64)` job in `Container images` runs this **after** the
existing container smoke and **before** publication. It checks the OCI revision
label, starts the image already loaded by the job, and never invokes Next build
or a dev server. The renderer is Chromium's software WebGL (SwiftShader).

All three tests share one Next container, disposable API and synthetic editor
session, with a different project and fresh Chromium context per case:

- **Live scene:** a real updated scene-list response is held after a backend
  write. Releasing it must change the visible pixels without remounting the
  editor or canvas. A real mouse drag must move the camera.
- **Desktop and mobile comment camera:** the existing #490 scenarios check
  strong ETags after a delayed scene read, photograph the displayed pixels
  while the real GLB is held, and verify that the GLB renders live after
  release without changing the frozen raster. Cancel and context loss preserve
  the draft; the browser must not write any data.

Failure blocks the frontend job. The Actions diagnostic artifact stores
scenario logs, images and Playwright traces plus service logs, not the SQLite
database or Library directory. Traces can include the disposable session, so
never run this harness with real credentials.

## Run with an existing image

From the repository root on Linux, with Docker running and a matching **already
built** frontend image loaded locally:

```bash
uv sync --frozen --no-dev --python 3.13 --project backend
uv sync --frozen --no-dev --python 3.13 --project integration
(cd frontend && npm ci && npx --no-install playwright install --with-deps --only-shell chromium)

artifacts=$(mktemp -d)
CP491_RUN=1 CP491_FRONTEND_IMAGE=camera-path-frontend:ci \
  CP491_EXPECTED_SHA="$(git rev-parse HEAD)" CP491_ARTIFACTS="$artifacts" \
  integration/.venv/bin/python -m pytest -c integration/pyproject.toml -s \
  integration/tests/test_production_browser_ci491.py \
  integration/tests/test_comment_capture_next_browser.py \
  --api-report="$artifacts/api-coverage.json"
```

Only for a deliberately different image revision, use that revision explicitly
in `CP491_EXPECTED_SHA`. This command does not compile or pull the frontend. The
Docker path uses host networking so Next can reach the fixture's loopback-only
API; Next itself also binds loopback and has no mounted volumes.

For an already-built standalone process, substitute
`CP491_FRONTEND_URL=http://127.0.0.1:3000` for the image settings. Start or restart
that process with the `CAMERA_PATH_BACKEND_URL` printed by pytest within the
30-second readiness window. The runner verifies that the frontend proxy can read
the newly seeded project and does not own/stop the caller's frontend. Never point
it at a live service. To inspect a saved trace:

```bash
(cd frontend && npx --no-install playwright show-trace "$artifacts/comment-capture/mobile/trace.zip")
```
