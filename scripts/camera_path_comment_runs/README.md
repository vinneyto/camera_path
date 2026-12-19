# Legacy stock Hermes Runs compatibility

New #348 comments use the [private Gateway conversation peer](../camera_path_comment_gateway/README.md),
not `POST /v1/runs`. Camera Path only uses the legacy transport to settle v3 events the previous
release already attempted, if the original loopback origin and key are still configured. It never
sends an unattempted old event or converts it into a new Gateway turn.

This isolated probe admits a real v3 request through the pinned stock API Server, simulates a lost
local admission receipt, then shows the new backend reusing the original frozen body and
idempotency key and observing the original run. It asserts a single inference and a single
attributed reply in the originating thread, with project chat and Runs sharing the same stock
listener and API key. A successful new comment with only the old comment transport settings
must not enqueue an event. No external provider, production service, or Hermes patch is needed.

## Reproduce locally

Run from the Camera Path repo root on Linux. Use a preinstalled Hermes test
interpreter with the pinned checkout's dependencies (`pytest`, `httpx`, etc.).
The test is opt-in and skipped in the normal script-test sweep.

```bash
cp_repo=$(pwd -P)
(cd "$cp_repo/backend" && uv sync --offline --locked --extra aws)
hermes_src=/home/deploy/.hermes/hermes-agent
scratch=/home/deploy/.hermes/cache/scratch
work=$(mktemp -d "$scratch/cp337.hermes-probe.XXXXXXXX")
git -C "$hermes_src" archive 364f6582025d4c9c85690e1030924699f175b02d | tar -xf - -C "$work"
mkdir -m 700 "$work/test-launch-home"
(
  cd "$work" || exit
  env -i HOME="$work/test-launch-home" PATH=/usr/local/bin:/usr/bin:/bin \
    TMPDIR="$scratch" PYTHONPATH="$work" PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 \
    CP335_PROBE_STOCK_HERMES=1 CP_TEST_STARTUP_TIMEOUT=120 \
    "$hermes_src/venv/bin/python" -B -m pytest -q -s \
    -p no:cacheprovider --basetemp "$work/probe-state" \
    "$cp_repo/scripts/tests/test_comment_runs_runtime_probe.py"
)
```