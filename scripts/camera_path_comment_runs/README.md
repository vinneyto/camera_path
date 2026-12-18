# Camera Path comment Runs (#335): stock runtime gate

## #337: isolated automated reply acceptance

The v3 Camera Path reply path needs the credential-bound Hermes Runs task policy
and context loader. The stock pin below does not implement that policy. Test in
an isolated source archive with the standalone `private-runs-context-recovery.patch`
applied to exactly `364f6582025d4c9c85690e1030924699f175b02d`, not in an installed
checkout. Verify its SHA-256:
`53dd4683d10a58b3d6f6e9b84e7e34879d28b973ae97a82766d36ef6420cb3d8`.
This separate Hermes artifact supersedes the earlier candidate; do not layer
the patches. It supports both `early-replay` and `late-replay` of a lost 202.
Use `-k late-replay` to run just the late first replay regression. This Camera
Path checkout does not ship or install the Hermes patch or activate the handler.
Keep production credentials and both Hermes state directories out of
the test. Camera Path and Hermes share a disposable owner-private Unix socket;
its filesystem pathname must fit the OS limit.

After syncing the Camera Path backend environment, set `CP_REPO` to its absolute
checkout, `PATCHED_HERMES` to the verified isolated source archive, and
`HERMES_PYTHON` to an interpreter containing that pin's test dependencies:

```bash
state=$(mktemp -d "${TMPDIR:?}/cp337.XXXXXX")
mkdir -m 700 "$state/home" "$state/t" "$state/io"
(
  cd "$PATCHED_HERMES" || exit
  env -i HOME="$state/home" PATH=/usr/local/bin:/usr/bin:/bin TMPDIR="$state/t" \
    PYTHONPATH="$PWD" HERMES_HOME="$state/home/.hermes" \
    HERMES_MANAGED_DIR="$state/home/managed" PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 \
    CP_TEST_STARTUP_TIMEOUT=65 CP337_TEST_PRIVATE_RUNS=1 CP337_SOCKET_DIR="$state/io" \
    "$HERMES_PYTHON" -B -m pytest -q -p no:cacheprovider --basetemp "$state/p" \
    "$CP_REPO/scripts/tests/test_comment_replies_native.py"
)
```

This test runs the real Camera Path HTTP service, its private work socket and
the existing Hermes Runs endpoint with a loopback model fixture. The test-only
observers forward only to that loopback Runs listener and that disposable Unix
socket. The first admission reaches real Hermes, but its HTTP 202 is dropped
before it reaches Camera Path. The test reads the durable outbox and observes
real Hermes callbacks: 425 before receipt, then 200 after retransmission with
identical bytes and key, original run ID and `replayed: true`. In `late-replay`,
the producer-side observer returns a temporary 503 for eligible replays instead
of holding a request past Camera Path's two-second send deadline. It opens the
gate only after another queued comment has reached inference and at least 14
seconds have elapsed since the first real 425, with no first-event receipt or
inference. The work socket is not gated; this models the effect of backlog on
replay, not an assertion about outbox ordering. The original run must then
complete with one inference and one attributed same-thread reply. Coverage
also includes In progress at inference time, isolation across two projects,
saved view and history, a follow-up after clarification, and unchanged scenes
even when the model claims it made an edit. Answers and clarifications must
include Camera Path's plain-text notice that the run made no scene changes.
The test does not activate the production trigger or inspect attachments.

For the Camera Path-only layer, run from `backend/`:

```bash
uv run --offline --locked --extra aws pytest -q tests/test_comment_event_private_replies.py
```

The deferred-replay case advances the producer clock across persisted retries
and verifies the 503 leaves no receipt, work stays pending, and the next attempt
uses the original request bytes and key. It does not simulate Hermes expiry.
The post-commit confirmation tests separately start from an already saved 202
and simulate the exact run reporting `queued` with `pre_inference_pending: true`.
Only then, if local work has not started, can settlement reserve another POST
within the original event age and shared attempt budget. The POST repeats the
original request and must return the original run ID with `replayed: true`;
it never replaces the saved admission. Normal queued/running and terminal runs
are not resubmitted. These loopback tests also cover mismatches and retry limits.

## Stock precondition (#335)

**Do not enable task handling on the shared API profile.** The pinned Hermes source
(`364f6582025d4c9c85690e1030924699f175b02d`) supplies runtime turn identity and an
idempotent result receipt, but ordinary `POST /v1/runs` does not supply the required
producer-scoped authority or per-run tool and context policy. There is intentionally
no production task plugin, result consumer, Camera Path write, or gateway config here.

## What the real loopback Runs probe checks

- A native Python plugin tool receives the admitted `camera-path-comment-<event_id>`
  as its runtime `session_id`, `task_id` and `bound_session_env("HERMES_SESSION_ID")`,
  independently of a different ID in the model's tool arguments. Read
  `bound_session_env`, not `get_session_env` (the latter can fall back to process
  environment). Use the runtime ID as a lookup key, **not** as authorization:
  the ordinary API bearer can address the same ID in another run and read the
  transcript. A body-supplied ID can also be resolved to a current transcript tip;
  future task handling must fail closed if the exact expected binding is lost.
- `Idempotency-Key: camera-path.comment.v1:<event_id>` returns the same run ID on
  identical replay without a second inference. Polling `GET /v1/runs/{run_id}`
  returns the exact session ID and final output. Neither authenticates a
  Camera Path principal or proves a Camera Path effect.
- A run can request a narrower toolset in its JSON and still present the shared
  `api_server` platform's terminal and file tools to the model. The probe does
  not execute them. The plugin tool is also available to an ordinary API turn
  under that same configuration. Conversely, in the disposable config with
  `platform_toolsets.api_server: []`, the plugin toolset explicitly declined,
  and tool-search disabled, no model tools are sent, but unrelated profile
  `MEMORY.md` still reaches the model even when the request includes
  `skip_memory: true`. An empty list alone need not suppress default-on plugin
  toolsets; inspect the actual model-facing surface.

Source trace at the pin: `gateway/platforms/api_server_runs.py` admits the session
and restricts what reaches `_create_agent`; `_run_agent_sync` binds turn identity.
`agent/tool_executor.py` and `tools/registry.py` pass runtime metadata separately
from model arguments. `gateway/platforms/api_server.py::_create_agent` selects
`platform_toolsets.api_server` and builds a regular `AIAgent`, with its profile's
model route and memory. `agent/agent_init.py::_init_memory` and
`agent/system_prompt.py` load prompt context independently of exposing a memory
tool. RoomLink is not an escape hatch: `api_server_room_dispatch.py` requires a
RoomLink grant, replaces the session ID, and derives its toolsets from the same
profile's API-server policy plus the room tool.

The existing model/provider configuration and native skills remain available via
this runtime, but not scoped to this task. The loopback provider saw the configured
synthetic model. A `model` alias can select a configured route; ordinary Runs use
normal session model precedence and provider fallback, not a per-run runtime
lock. Stock skill config and tools are profile/platform
facilities, not an approved-skill grant specific to a Run. For the first slice,
use the approved model/provider without unapproved fallbacks, and supply only a
pinned, reviewed skill's instruction text as static guidance (no template shell
or generic skill management as a capability). Neither guidance nor a tool's
self-check can remove other tools or ambient memory from a run.

## Smallest next implementation once the boundary exists

Keep the existing authenticated Runs listener. Add a separately authorized,
server-defined task policy bound to the producer principal and immutable event
receipt at admission, applied **before** history, context and model construction.
The policy must pin the allowed model/provider, disable unrelated history, memory
and context files, and expose either no tools or only the reviewed task tool. It
must keep task transcripts and run outputs out of ordinary sessions' reads, search
and resume; prove both directions. The event-shaped session ID, idempotency key,
prompt contents and model-reported identities are not policy selectors. A truly
isolated API profile could use stock platform-wide settings instead, but would
require a separately approved deployment change and is outside this scope.

Prefer a reply-only slice first, with a constrained context reader and a
server-side consumer for the final proposal:

1. Journal the admitted `(event_id, run_id, session_id)` in the producer's trusted
   state. Resolve the exact private `/internal/comment-events/{event_id}` record,
   verify publisher and enabled condition, and independently match its message to
   the live pin/thread and project. Process writes in comment order within a
   thread; different threads may proceed independently. Return only bounded
   relevant thread text, saved camera metadata and (when needed) an allowlisted
   snapshot of live scene fields. Never expose endpoint selection, credentials,
   attachments, or arbitrary HTTP. Camera metadata does not prove image inspection.
2. Accept only a bounded typed directive, such as no-op or a plain-text reply. Poll
   by the journaled run ID, require the expected session and successful final
   status, and ignore model-supplied target IDs. Recheck the event and enable fence
   before a write. Bind a deterministic client reply ID and exact payload to the
   originating pin and event; use Camera Path's standard authenticated append
   route with `If-Match`, then re-read the exact reply and verify content, origin
   and server attribution before reporting success. No auxiliary delivery.
3. If edits are later implemented, allow at most one narrowly typed primary effect,
   with a durable claim of the exact request, expected revision, and bound reply
   identity. Use the standard revision-guarded Camera Path mutation and verify
   the exact effect and revision by readback before acknowledging success. Stop
   and reconcile an uncertain edit; never reissue it. Do not retry an event as a
   different effect. An output consumer solves the write fence, **not** the current
   Runs inference/context boundary.

## Reproduce the offline proof

Run from the Camera Path repo root on Linux. Use a preinstalled Hermes test
interpreter with the pinned checkout's dependencies (`pytest`, `httpx`, etc.).
The tests use the stock gateway HTTP listener and agent loop with a deterministic
loopback provider, a read-only synthetic witness tool, and scratch state. The
admission smoke test additionally starts the real Camera Path HTTP fixture. It
commits a comment, verifies the stock run receipt, and restarts the sender with
its receipt missing to check that replay does not run the model again. This
proves delivery only, not a Camera Path edit or reply. The gateway fixture
blocks non-loopback connections, and no test uses production keys or project data.
These tests are opt-in and skipped by the ordinary Camera Path script test sweep.

```bash
cp_repo=$(pwd -P)
(cd "$cp_repo/backend" && uv sync --offline --locked --extra aws)
hermes_src=/home/deploy/.hermes/hermes-agent
scratch=/home/deploy/.hermes/cache/scratch
work=$(mktemp -d "$scratch/cp335.hermes-probe.XXXXXXXX")
git -C "$hermes_src" archive 364f6582025d4c9c85690e1030924699f175b02d | tar -xf - -C "$work"
(
  cd "$work" || exit
  env -i HOME="$work/test-launch-home" PATH=/usr/local/bin:/usr/bin:/bin \
    TMPDIR="$scratch" PYTHONPATH="$work" PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 \
    CP335_PROBE_STOCK_HERMES=1 "$hermes_src/venv/bin/python" -B -m pytest -q \
    -p no:cacheprovider --basetemp "$work/probe-state" \
    "$cp_repo/scripts/tests/test_comment_runs_runtime_probe.py"
)
```
