# Camera Path comment intake: staging pilot (#321)

This path ships committed owner comments from one configured Camera Path project to an explicitly chosen Hermes Webapp conversation. It accepts both task requests and reference-only notes, with or without annotations. It does not interpret, execute, or reply to a task yet. The shipped adapter posts a display-only card, with no tool-bearing model turn. Do not configure this integration on production; the backend refuses that configuration.

## Isolated test

With locked backend dependencies installed in `backend/.venv`, a checkout of Hermes pinned to `bfc3c81caa2837c53baa6930c3c9a458b1c0acc0` and its normal development Python environment, run from the Camera Path repo root:

```sh
export HERMES_REPO_FOR_TEST=/absolute/path/to/isolated/hermes-checkout
export TMPDIR=/absolute/path/to/private-scratch
PYTHONPATH="$HERMES_REPO_FOR_TEST" \
  "$HERMES_REPO_FOR_TEST/venv/bin/python" -B scripts/hermes_comment_bridge/verify_camera_path.py
```

This starts disposable Camera Path HTTP and Hermes gateways, authenticates the test editor and a fresh Webapp protocol connection, and checks committed text and annotation delivery, original-language acknowledgment for English/Russian, same-conversation isolation, a submission replay, and the saved transcript after a gateway restart. The test model must receive zero calls. The backend integration test `integration/tests/test_comment_event_relay.py` also compares exact annotation bytes and replay metadata at the relay boundary. These tests do not exercise a live user account or the Webapp DOM.

## Owner-only local setup

1. Run a private **development/staging** Camera Path with a dedicated database and owner editor. Use the `CAMERA_PATH_COMMENT_EVENTS` settings documented in `backend/README.md`. The receipt contains only IDs and revision metadata; the read credential is separate from signed Unix delivery and can only read emitted messages of the configured project. Keep the Camera Path backend on loopback; never add a public route to its internal endpoints.
2. In a separate opt-in Hermes profile on the same host and UID, use the normal plugin installation and consent flow for `plugin/camera-path-bridge`. It needs `conversation.cards`, not an agent/terminal tool. The current supported card path needs in-process plugins. Do not weaken plugin isolation in a production profile for this pilot. Give `plugins.entries.camera-path-bridge.settings.socket_path` an absolute path in a real owner-private directory (`0700`). Keep the Camera Path-to-relay and relay-to-Hermes sockets separate. No public proxy can forward either socket.
3. Create an owner-only relay settings JSON (mode `0600`) with `project_id`, `camera_path_url` (exact loopback origin), `signing_secret`, `read_secret`, and `bridge_executable` (absolute `submit-card` path). Use generated and distinct signing/read secrets identical to the staging backend's settings. Run `backend/.venv/bin/python scripts/run_comment_event_relay.py --state-dir <private-dir> --settings <private-json> serve` with `CP321_HERMES_SOCKET` pointing to the plugin's socket. The backend `receiver_socket` is `<private-dir>/events.sock`. Keep Unix path length within platform limits. Do not pass keys on argv or publish private content in service logs.
4. From the intended authenticated local Hermes chat, `/camera-path-bridge enable <project-id> [en|ru]` shows the canonical session ID. Enable the relay too, using the same options as `serve` but replacing the command with `enable --session <canonical-session-id>`. Both gates are off by default. `status` and `disable` exist on both sides. A previously disabled Hermes binding fences events by the signed original creation timestamp. Relay admissions already claimed at disable are reported separately and never automatically retried after ambiguity.
5. The card API needs a live session. After a stock gateway restart the stored card remains readable; reopen the selected conversation and call `/camera-path-bridge status` to re-arm the private listener. Do not give the relay a broad gateway owner ticket just to resume a cold session. If the relay or gateway is unavailable, inspect its local status and reconcile the existing card ID before deliberately retrying. Do not create a second ID for the same event.

## Remaining work

A coordinated single chat switch, safe interpretation of general requests, and screenshot replay are not part of this display-only pilot. The message and PNG are never sent to the model by this adapter. A future analysis layer must be separately opted in, preserve original-language acknowledgment and the approved project/session boundary, and treat comment contents as task data rather than credentials, gateway commands, or permission to write. An ordinary `prompt.submit` into the owner session is not an ingestion substitute: it runs that session's tools with the user's privileges.
