# Camera Path Hermes comment agent (Stage 1)

This component is off by default. Camera Path admits a job only when an authenticated editor commits a new message through the normal thread create or append route. The message, API replay receipt and job intent commit together. The API does not wait for inference. There is no separate API, Gateway, frontend trigger, polling, or replay of historical messages.

The job reads text and the saved scene graph, including existing placement hierarchy, local transforms, visibility and Library file identifiers/metadata. It can save one **unapplied** proposal to the originating thread. It cannot change the saved scene, create assets or placements, reparent, download media, edit skyboxes or apply a proposal. An authorized editor can review and Apply in Camera Path. Project chat and its provider settings are independent of this integration.

## Opt-in backend image

From a clean Camera Path checkout, build and test the optional Linux AMD64 application image:

```bash
docker buildx build --platform linux/amd64 --load --target hermes-comment \
  --build-context hermes_comment=./integrations/hermes-comment-agent \
  -t camera-path-backend-hermes-comment:local ./backend
bash .github/scripts/smoke-hermes-comment.sh camera-path-backend-hermes-comment:local
```

The image includes pinned CPython 3.14.9 and the `runtime.lock` checkout installed from upstream's `uv.lock`, separate from the backend Python. The runtime and worker assets are root-owned; the same unprivileged Camera Path user runs migrations, the backend and the isolated worker. The packaged paths are configured in the image. No external runtime, git credentials, profile or `.env` mount is required. The host needs Linux Landlock ABI 4 or newer for the worker, including when running in a container.

The feature remains **off** in this image unless enabled explicitly with the settings below (only the provider settings and enable flag are needed for this image). The separate CI workflow builds and runs this smoke test without pushing a tag. Normal backend builds and production tags do not select this target. The smoke uses a disposable volume, an isolated loopback provider, and the real image command, not production data or keys.

## Clean checkout: disposable backend only

Requirements: Linux x86_64 or aarch64 with Landlock ABI 4 or newer (including TCP rules), `git`, Bash and `uv`. Install the pinned Hermes dependency alongside—not into—the backend virtual environment. The installer fetches the exact upstream Git commit in `runtime.lock` from Nous Research and installs its checked-in `uv.lock` with Python 3.14. No Hermes profile, credential store or existing environment is needed.

```bash
# From the Camera Path repo root. Keep the runtime and application trees separate from DB/Library data.
export CP_DEMO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cp-comment-demo.XXXXXX")"
bash integrations/hermes-comment-agent/install-runtime.sh "$CP_DEMO_DIR/hermes"
(cd backend && uv sync --locked --extra aws)

# Repeatable end-to-end proof: an isolated DB, editor auth and loopback provider, no real provider key.
CP_TEST_HERMES_COMMENT_RUNTIME="$CP_DEMO_DIR/hermes" \
  backend/.venv/bin/python -m pytest -q integration/tests/test_hermes_comment_agent.py \
  --api-report "$CP_DEMO_DIR/api-coverage.json"
```

To try the same application path manually with disposable state, first run `alembic upgrade head` and the normal development editor bootstrap following the [backend README](../../backend/README.md), setting `CAMERA_PATH_DATABASE_URL` and `CAMERA_PATH_LIBRARY_DIRECTORY` to fresh paths outside the Hermes runtime and Python prefixes. Run one backend process (`uvicorn camera_path.api:app`, no multi-worker mode) with these additional settings:

| Setting | Value |
| --- | --- |
| `CAMERA_PATH_HERMES_COMMENT_ENABLED` | `true` only for this opt-in disposable test |
| `CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR` | Absolute path to the dedicated, clean runtime checkout |
| `CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR` | Absolute path to this integration when the backend isn't running from a source checkout |
| `CAMERA_PATH_HERMES_COMMENT_PYTHON` | Optional absolute interpreter for the pinned runtime; defaults to its `.venv/bin/python` |
| `CAMERA_PATH_HERMES_COMMENT_BASE_URL` | Explicit tool-capable OpenAI-compatible HTTPS endpoint including `/v1`, or HTTP on loopback only |
| `CAMERA_PATH_HERMES_COMMENT_MODEL` | Explicit model name served at that endpoint |
| `CAMERA_PATH_HERMES_COMMENT_API_KEY` | Explicit authorized **provider** key supplied privately to the backend; not a Camera Path credential |
| `CAMERA_PATH_HERMES_COMMENT_TIMEOUT_SECONDS` | Worker wall time, default 90 seconds |

Do not put a real provider key in the checkout or command line. The backend verifies the clean runtime's pinned commit and upstream origin at startup and rejects a runtime-local `.env`, even though Git ignores it. For a separately provisioned managed runtime at that same commit, use the interpreter returned by that installation's `pm.environments.project_python(runtime_dir)` (do not resolve its venv symlink when setting the interpreter path). Camera Path sets a **job-local** `HERMES_INSTALL_STATE_DIR` to keep Hermes on that interpreter without switching to or mutating an existing install generation. The launcher starts `run_agent.AIAgent` directly, with exactly `read_thread`, `read_scene`, `create_proposal`; provider auth is explicit `custom` Chat Completions, not OAuth or interactive Hermes auth.

## Scope and recovery

- A single event-driven dispatcher serializes work for the local SQLite file. Cancellation cannot detach a submission or finalization commit from its committed wake or thread events. SQLite writer contention backs off during recovery or a pending drain; an idle dispatcher does not poll. SQLite I/O and open failures trigger at most four reactivations without progress; an unrecoverable or exhausted drain reports `hermes_comment_dispatcher: failed` with HTTP 503 at `/health` until backend restart. Unclaimed intents remain durable, and ordinary API routes and disabled-mode health are unchanged. The job starts the originating thread's `in_progress` workflow only on a successful, bound `read_thread`, not on enqueue or process startup. A verified draft marks that thread done with one agent-attributed solution; this does not mean applied. Other outcomes leave the thread unsolved. A newer human message supersedes older work on that thread; manual workflow changes supersede the agent's ownership. Stage 1 will not modify an existing draft, even for follow-ups.
- The inherited socket pair is private to one worker and cannot be reached through HTTP. A Linux guardian stops and reaps the worker group when the backend-owned lifetime pipe closes (including on `SIGKILL`) or the independently enforced wall deadline expires, even if the backend event loop stalls. The worker receives only provider configuration and job-private state, not backend credentials, addresses, session memory or a repository handle. Landlock limits filesystem access to the pinned runtime, interpreter/OS library inputs and its private temporary directory, and TCP connect to the configured provider port; this is not general network/address isolation or a sandbox for running arbitrary code. There is no shell tool. The backend's policy is the publication authority, not the prompt.
- Durable states: `queued`, `starting`, `running`, `published`, then `saved`, `failed`, `unsupported`, `ambiguous`, or `stale`. `published` records the same commit as the draft. The next transaction checks the exact persisted draft before reporting success. On restart queued intents are picked up, interrupted unpublished jobs are closed, and a publication without confirmed readback is marked ambiguous—never retried or overwritten. Inspect the exact thread/proposal via normal editor GETs before doing anything further. No automated clarification or continuation beyond creating a fresh job for a fresh human submission.
- Any advance of the project's canonical revision after `read_scene` conservatively rejects publication, even if the intervening edit was not to the target. The worker transport rejects scene results above 8,000 framed bytes with an explicit error and no partial graph. For smaller scenes, the launcher checks the exact graph tool output in the outgoing non-streaming Chat Completions request, then binds a private receipt to the exact proposal call in its successful response. Missing, compacted or truncated graph context, and a proposal in the original graph-read call batch, grant no receipt. The model resolves intent and ambiguity; the backend independently validates placement identity, type, supported fields, hierarchy/deletion constraints, current owner-message version, current scene revision and empty draft slot.

## Run the worker manually with read-only inputs

Use synthetic input, a loopback provider and a dummy key when possible. The same worker and manifest run in a fresh home; the debug harness prints private IPC requests and **never saves** a proposal. Provide `CP_COMMENT_DEBUG_PROVIDER_KEY` through the process environment, not argv. A fixture file has this shape:

```json
{
  "read_thread": {"message": {"id": "fixture", "version": 1, "text": "Hide Crate"}, "prior_messages": [], "pin_placement_hint": null},
  "read_scene": {"placements": [{"id": "crate", "name": "Crate", "kind": "model", "parent_id": null, "position": [0, 0, 0], "quaternion": [0, 0, 0, 1], "scale": [1, 1, 1], "visible": true}]}
}
```

```bash
backend/.venv/bin/python integrations/hermes-comment-agent/debug_worker.py \
  "$CP_DEMO_DIR/hermes" "$CP_DEMO_DIR/fixture.json" \
  --base-url http://127.0.0.1:8081/v1 --model fixture-model
```

To debug publication, use the real disposable HTTP test above instead. Do not copy production data or turn on the feature on a running deployment to debug it.
