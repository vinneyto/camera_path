# Camera Path comment-to-chat (#337): stock runtime probe

The Camera Path worker uses `POST /v1/runs` with one `input` string and reads
`GET /v1/runs/{run_id}`. It sends a normal owner chat-equivalent turn, not a
privileged task protocol. It does not configure Hermes. The probe starts the
exact stock source on loopback with disposable state and a loopback provider.
Camera Path also runs its real HTTP API with disposable SQLite, Library, and
editor credentials. No external provider, production service, custom plugin,
or Hermes patch is needed.

## Stock contract at `364f6582025d4c9c85690e1030924699f175b02d`

- `gateway/platforms/api_server_runs.py::_handle_runs` accepts string `input`
  and defaults `session_id` to the new `run_id` with no session selector.
  `_replay_or_conflict` returns the original run on identical replay. `202` is
  admission only.
- `_handle_get_run` loads the status of the owned run. The ordinary execution
  path and `api_server_authority_runs.py::run_projection` expose `run_id`,
  `session_id`, `status`, and final text `output`. `running` is observable but
  not a pre-inference callback. `completed` may be the first observed state.
- Stock API Runs use the existing profile and its normal tools and context.
  They do not form a new security boundary or insert a message into a selected
  owner chat. Camera Path supplies no session selector; its own committed pin
  decides where any reply is stored, not values returned by the model.

The probe holds the first model response to verify `in_progress` before a
reply, restarts Camera Path during that run, and checks inputs and attributed
replies for two interleaved projects and a same-thread follow-up. It then edits
the trigger and simulates loss of the local admission record. Stock replay
must recover the same run and frozen input without another model request or
reply. No automated reply may enqueue work.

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
