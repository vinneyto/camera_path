# Camera Path Hermes comment conversations

This component is off by default. When enabled, a newly committed editor message through the normal thread create or append route can start a conversational turn. The ordinary submit response never waits for the model. There is no separate API, Gateway, frontend trigger, polling, mention or text-based routing.

Hermes can answer or ask for clarification as an attributed `local_agent` reply in the same thread, without changing its workflow status. Each turn uses a fresh pinned worker and recent saved thread history, so a later message can continue the exchange. Opt-in scene tools can inspect saved placements and publish one unapplied proposal per turn. Follow-ups append immutable versions. Neither the worker nor publication can apply scene changes. The released manual draft and Apply paths and ordinary project chat are unchanged.

Replies longer than the 2,000-character comment limit are saved with a truncation notice, provided the triggering turn is still current.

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
| `CAMERA_PATH_HERMES_COMMENT_API_KEY` | Explicit authorized **provider** key; not a Camera Path credential |
| `CAMERA_PATH_HERMES_COMMENT_TIMEOUT_SECONDS` | Worker wall time, default 90 seconds |

Supply the model, URL and provider key in the service process environment, not the backend's application `.env`, checkout or command line. On opt-in, worker setup forwards only those explicit startup inputs, and the isolated launcher validates them at startup and again before each turn, derives the single TCP port from the URL, and removes those inputs from the worker environment before importing Hermes. They are not part of conversation or tool traffic. The backend verifies the clean runtime's pinned commit and upstream origin at startup and rejects a runtime-local `.env`, even though Git ignores it. For a separately provisioned managed runtime at that same commit, use the interpreter returned by that installation's `pm.environments.project_python(runtime_dir)` (do not resolve its venv symlink when setting the interpreter path). Camera Path sets a **turn-local** `HERMES_INSTALL_STATE_DIR` to keep Hermes on that interpreter without switching to or mutating an existing install generation. The launcher starts `run_agent.AIAgent` directly with exactly `read_scene` and `create_proposal`; provider auth is explicit `custom` Chat Completions, not OAuth or interactive Hermes auth.

## Scope and recovery

- The existing editor submission and idempotency receipt commit with one private eligibility bit on the message. An exact replay can wake an already-pending turn but cannot admit anything new. Historical or disabled-mode messages, rejected submits, local-agent messages, and edits neither admit nor replay work. An edit withdraws still-pending input; if already claimed it fences the old version even if the same text is restored. Converting a pin to an anchor retires pending input and ownership for that pin; restoring it does not revive that turn.
- The event-driven dispatcher holds one process lock per local SQLite file and one durable active input per thread. It consumes input when claimed. A new human message does not cancel an in-flight turn; the next turn can see the earlier Hermes reply and proposal even if the user typed ahead. Context is capped at twelve prior dialogue messages and four prior proposal references with typed operations, scoped to the pin through the triggering turn. No attachments or tool reasoning enter this history. Status is independent of the conversation lease. An interrupted turn is not repeated; recovery clears its ownership and settles incomplete activity, retaining only not-yet-consumed input. No released history is backfilled as input. Revision 0070 adds proposal history on top of the conversational 0069. Databases made with the superseded prototype's 0069 need a fresh disposable database or a downgrade using that prototype's checkout first.
- Submission/finalization cancellation cannot detach a DB commit and its notifications. SQLite writer contention backs off during recovery or a triggered drain; idle does not poll. SQLite I/O and open failures trigger up to four reactivations without progress; an unrecoverable/exhausted drain reports `hermes_comment_dispatcher: failed` (HTTP 503 at `/health`). Ordinary routes and disabled-mode health are unchanged.
- The private inherited socket is not reachable through HTTP. A Linux guardian stops and reaps the worker group when the backend lifetime pipe closes or the hard deadline expires, even if the backend stalls. Only explicit provider config enters the fresh private worker, never backend credentials, ambient profiles, or a repository handle. Landlock limits filesystem access to the runtime, interpreter/OS library inputs and its private directory, and TCP connect to the configured provider port; this is not general network/address isolation or a sandbox for running arbitrary code. No shell is exposed.
- The graph includes existing placement hierarchy, local transforms, visibility and Library file identifiers/metadata, not download URLs or media. It is read in the same snapshot as the turn and proposal fences and rejected above 8,000 framed bytes, never partially returned. The worker verifies the entire outgoing graph and binds the private, single-use receipt to the exact returned proposal call and arguments. Only the server can record a publication. It rechecks owner message version, graph identity, manual draft and immutable version head, validates typed operations, and commits the proposal with its attributed activity outcome. An uncertain commit is resolved by scoped exact readback, not a second write.
- The normal thread GET exposes optional `tool_activity` on a server-authored message. Its stable ID carries the started and settled state; ordinary comment message events invalidate the read after each commit. Failed attempts never link a version. The activity uses fixed labels, not model summaries, raw arguments or private output. An authorized editor can read oldest-first versions under `thread/scene-proposals`, select one version by ID and Apply it with that exact version's `review_token`. Relevant canonical drift conflicts; unrelated chat writes do not. Applied versions and payloads remain readable. Switching off intake does not discard or hide saved history. Do not schema-downgrade a database with proposal activity; the migration refuses to discard it.

## Run the worker manually with read-only inputs

Use synthetic input, a loopback provider and a dummy key when possible. The same worker and manifest run in a fresh home; the debug harness prints tool names and the final reply, rejects proposal writes and **never writes** to Camera Path. Provide `CP_COMMENT_DEBUG_PROVIDER_KEY` through the process environment, not argv. A fixture file has this shape:

```json
{
  "conversation": {"message": "Can you inspect the crate?", "prior_messages": [], "pin_placement_hint": null},
  "read_scene": {"placements": [{"id": "crate", "name": "Crate", "kind": "model", "parent_id": null, "position": [0, 0, 0], "quaternion": [0, 0, 0, 1], "scale": [1, 1, 1], "visible": true}]}
}
```

```bash
backend/.venv/bin/python integrations/hermes-comment-agent/debug_worker.py \
  "$CP_DEMO_DIR/hermes" "$CP_DEMO_DIR/fixture.json" \
  --base-url http://127.0.0.1:8081/v1 --model fixture-model
```

To debug persisted replies, use the real disposable HTTP tests above instead. Do not copy production data or turn on the feature on a running deployment to debug it.