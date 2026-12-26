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

# Transport-focused checks: real worker, private socket, and both loopback model APIs.
CP_TEST_HERMES_COMMENT_RUNTIME="$CP_DEMO_DIR/hermes" \
  backend/.venv/bin/python -m pytest -q integration/tests/test_hermes_comment_worker_transports.py
```

To try the same application path manually with disposable state, first run `alembic upgrade head` and the normal development editor bootstrap following the [backend README](../../backend/README.md), setting `CAMERA_PATH_DATABASE_URL` and `CAMERA_PATH_LIBRARY_DIRECTORY` to fresh paths outside the Hermes runtime and Python prefixes. Run one backend process (`uvicorn camera_path.api:app`, no multi-worker mode) with these additional settings:

| Setting | Value |
| --- | --- |
| `CAMERA_PATH_HERMES_COMMENT_ENABLED` | `true` only for this opt-in disposable test |
| `CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR` | Absolute path to the dedicated, clean runtime checkout |
| `CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR` | Absolute path to this integration when the backend isn't running from a source checkout |
| `CAMERA_PATH_HERMES_COMMENT_PYTHON` | Optional absolute interpreter for the pinned runtime; defaults to its `.venv/bin/python` |
| `CAMERA_PATH_HERMES_COMMENT_PROVIDER` | `openai-api` (default, direct OpenAI API-key billing); `custom` for an explicitly authorized compatible endpoint such as the disposable loopback test fixture |
| `CAMERA_PATH_HERMES_COMMENT_API_MODE` | `codex_responses` (default, OpenAI Responses) or `chat_completions`; choose a mode supported by the configured model/endpoint |
| `CAMERA_PATH_HERMES_COMMENT_BASE_URL` | Explicit direct OpenAI HTTPS `/v1` base for `openai-api` (e.g. `https://api.openai.com/v1`); trusted HTTPS base or HTTP on loopback only for `custom` |
| `CAMERA_PATH_HERMES_COMMENT_MODEL` | Explicit model name served at that endpoint |
| `CAMERA_PATH_HERMES_COMMENT_API_KEY` | Explicit authorized **provider** key; not a Camera Path credential |
| `CAMERA_PATH_HERMES_COMMENT_TIMEOUT_SECONDS` | Worker wall time, default 90 seconds |

Supply provider settings in the service process environment, not the backend's application `.env`, checkout or command line. On opt-in, worker setup forwards only these startup inputs. The launcher validates them offline at startup and again before each turn, derives the single TCP port from the URL, and removes those inputs from the worker environment before importing Hermes. It checks that Hermes resolves the same provider, endpoint, API mode and explicit key. There is no OAuth, ChatGPT plan authorization, ambient credential lookup, or fallback route. The backend verifies the clean runtime's pinned commit and upstream origin at startup and rejects a runtime-local `.env`, even though Git ignores it. For a separately provisioned managed runtime at that same commit, use the interpreter returned by that installation's `pm.environments.project_python(runtime_dir)` (do not resolve its venv symlink when setting the interpreter path). Camera Path sets a **turn-local** `HERMES_INSTALL_STATE_DIR` to keep Hermes on that interpreter without switching to or mutating an existing install generation. The launcher starts `run_agent.AIAgent` directly with exactly `query_scene_objects` and `create_proposal`. Hermes runs the model conversation and calls registered handlers; the app never reads model-provider requests or responses. A loopback `custom` endpoint is registered by name in the isolated Hermes configuration so Hermes honors either selected API mode.

## Manage the OpenAI provider from the Web UI

1. Apply `alembic upgrade head` before starting the backend. Generate a Fernet master key with the backend Python (one `cryptography.fernet.Fernet.generate_key()` value) and put it in the server's secret manager as `CAMERA_PATH_HERMES_COMMENT_SETTINGS_KEY`. Keep it out of repository files, logs, browser configuration and worker environments. Retain the same master key across restarts and back it up separately from SQLite.
2. Over HTTPS, sign in as the installation editor and open **Profile & settings → Agent provider**. Choose `gpt-6.2-sol` (default), `gpt-6.1-terra`, or `gpt-6-luna`. All use OpenAI Responses with `medium` effort. Enter a direct OpenAI API key; ChatGPT subscriptions and OAuth are not supported. **Test connection** sends a short, tool-free request via the pinned runtime and never saves the candidate key or runs a comment turn. The runtime must be installed even if comment execution is disabled.
3. Save to use the chosen settings for new comment turns. An already-running turn keeps its original model and key. A model-only save keeps the stored key; an explicit removal deletes it. A saved key is never displayed. To rotate the provider credential, replace it here and retire the old key separately after in-flight turns finish.

Managed settings do not enable comment intake or replay history. Until managed mode is first configured, existing environment-only installations keep their operator configuration. Once managed mode is recorded in SQLite, no environment credential is used—even before the first save, after removal, or if the master key is missing or invalid. Remove old provider environment variables when migrating to managed mode. If the master key is lost, the old credential cannot be recovered; configure a new master key and replace the saved provider key. Do not downgrade the schema or re-enable a legacy environment credential to recover it. Ordinary project chat is unaffected.

## Scene queries and proposals

- `query_scene_objects` takes optional `parent_id`, `name`, `ids`, `fields`, `limit` and `cursor`. Filters combine with AND. Omit `parent_id` for any parent; pass a saved ID for only its direct children, or explicit `null` for roots. `name` is a case-insensitive substring, and repeated names stay distinct. Unknown or foreign placement IDs are rejected.
- Pages return flat `{objects, has_more, next_cursor}` data. Rows always have `id`, `name` and `parent_id`. Select additional `kind`, `position`, `quaternion`, `scale`, `visible`, `asset_id`, `file_id`, `light_type` or `primitive_type` as needed. No children arrays, raw asset metadata, URLs or media are returned. The default page limit is 20 (maximum 50); ID batches also allow at most 50. Use `next_cursor` with the same filters, fields and limit to continue.
- `create_proposal(operations, summary)` is separate and saves one immutable unapplied version. Query each target and the fields to be changed (or its `kind` for a deletion); multiple successful queries can supply the needed details. The backend binds tool calls to the current thread and trigger, checks typed operations and current dependencies, and owns the proposal and its activity. It does not require the entire scene to be read. An uncertain commit is resolved by scoped exact readback, not a second write.
- Both handlers use the exact same `{tool,args}` private frames regardless of API mode. Closed argument objects are checked by the registry and validated by the backend. Both model-facing function definitions opt out of provider strict-schema normalization to allow omitted optional properties; explicit `parent_id: null` remains a valid, distinct selection.

## Scope and recovery

- The existing editor submission and idempotency receipt commit with one private eligibility bit on the message. An exact replay can wake an already-pending turn but cannot admit anything new. Historical or disabled-mode messages, rejected submits, local-agent messages, and edits neither admit nor replay work. An edit withdraws still-pending input; if already claimed it fences the old version even if the same text is restored. Converting a pin to an anchor retires pending input and ownership for that pin; restoring it does not revive that turn.
- The event-driven dispatcher holds one process lock per local SQLite file and one durable active input per thread. It consumes input when claimed. A new human message does not cancel an in-flight turn; the next turn can see the earlier Hermes reply and proposal even if the user typed ahead. Context is capped at twelve prior dialogue messages and four prior proposal references with typed operations, scoped to the pin through the triggering turn. No attachments or tool reasoning enter this history. Status is independent of the conversation lease. An interrupted turn is not repeated; recovery clears its ownership and settles incomplete activity, retaining only not-yet-consumed input. No released history is backfilled as input. Revision 0070 adds proposal history on top of the conversational 0069. Databases made with the superseded prototype's 0069 need a fresh disposable database or a downgrade using that prototype's checkout first.
- Submission/finalization cancellation cannot detach a DB commit and its notifications. SQLite writer contention backs off during recovery or a triggered drain; idle does not poll. SQLite I/O and open failures trigger up to four reactivations without progress; an unrecoverable/exhausted drain reports `hermes_comment_dispatcher: failed` (HTTP 503 at `/health`). Ordinary routes and disabled-mode health are unchanged.
- The private inherited socket is not reachable through HTTP. A Linux guardian stops and reaps the worker group when the backend lifetime pipe closes or the hard deadline expires, even if the backend stalls. Only explicit provider config enters the fresh private worker, never backend credentials, ambient profiles, or a repository handle. Landlock limits filesystem access to the runtime, interpreter/OS library inputs and its private directory, and TCP connect to the configured provider port; this is not general network/address isolation or a sandbox for running arbitrary code. No shell is exposed.
- The normal thread GET exposes optional `tool_activity` on a server-authored message. Its stable ID carries the started and settled state; ordinary comment message events invalidate the read after each commit. Failed attempts never link a version. The activity uses fixed labels, not model summaries, raw arguments or private output. An authorized editor can read oldest-first versions under `thread/scene-proposals`, select one version by ID and Apply it with that exact version's `review_token`. Relevant canonical drift conflicts; unrelated chat writes do not. Applied versions and payloads remain readable. Switching off intake does not discard or hide saved history. Do not schema-downgrade a database with proposal activity; the migration refuses to discard it.

## Run the worker manually with read-only inputs

Use synthetic input, a loopback provider and a dummy key when possible. The same worker and manifest run in a fresh home; the debug harness prints tool names and the final reply, rejects proposal writes and **never writes** to Camera Path. Provide `CP_COMMENT_DEBUG_PROVIDER_KEY` through the process environment, not argv. A fixture file has this shape:

```json
{
  "conversation": {"message": "Can you inspect the crate?", "prior_messages": [], "pin_placement_hint": null},
  "queries": [
    {"args": {"name": "crate"}, "result": {"objects": [{"id": "crate", "name": "Crate", "parent_id": null}], "has_more": false, "next_cursor": null}},
    {"args": {"ids": ["crate"], "fields": ["position", "visible"]}, "result": {"objects": [{"id": "crate", "name": "Crate", "parent_id": null, "position": [0, 0, 0], "visible": true}], "has_more": false, "next_cursor": null}}
  ]
}
```

```bash
backend/.venv/bin/python integrations/hermes-comment-agent/debug_worker.py \
  "$CP_DEMO_DIR/hermes" "$CP_DEMO_DIR/fixture.json" \
  --base-url http://127.0.0.1:8081/v1 --model fixture-model --api-mode chat_completions
```

To debug persisted replies, use the real disposable HTTP tests above instead. Do not copy production data or turn on the feature on a running deployment to debug it.