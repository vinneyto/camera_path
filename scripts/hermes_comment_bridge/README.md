# Camera Path comment intake: staging pilot (#321)

This path ships committed owner comments from one configured Camera Path project to an explicitly chosen Hermes Webapp conversation. It accepts both task requests and reference-only notes, with or without annotations. It does not interpret, execute, or reply to a task yet. The shipped adapter posts a display-only card, with no tool-bearing model turn. Shipping the backend does not activate the integration. In production, leave `CAMERA_PATH_COMMENT_EVENTS` unset until the owner explicitly requests activation. Production reads require a separate owner-private Unix socket; the public Camera Path server does not expose the reader routes even with the read bearer.

## Isolated test

With locked backend dependencies installed in `backend/.venv`, a checkout of Hermes pinned to `bfc3c81caa2837c53baa6930c3c9a458b1c0acc0` and its normal development Python environment, run from the Camera Path repo root:

```sh
export HERMES_REPO_FOR_TEST=/absolute/path/to/isolated/hermes-checkout
export TMPDIR=/absolute/path/to/private-scratch
PYTHONPATH="$HERMES_REPO_FOR_TEST" \
  "$HERMES_REPO_FOR_TEST/venv/bin/python" -B scripts/hermes_comment_bridge/verify_camera_path.py
```

This starts disposable Camera Path HTTP, relay, and Hermes gateways. It drives all three owner commands over the authenticated Webapp protocol, checks that a different conversation cannot inspect or take over the binding, and tests recovery after a lost enable reply and an unavailable control socket during disable. It compares exact English/Russian cards and their IDs in the chosen transcript, including after a gateway restart. Disabled or unconfirmed work must not appear in the transcript, and there must be zero model calls. `verify_bridge.py` separately covers card FIFO, replay, and both admission fences; `integration/tests/test_comment_event_relay.py` checks exact annotation bytes and replay metadata at the relay boundary. These tests do not exercise a live user account or the Webapp DOM.

## Owner-only local setup

1. Run a private **development/staging** Camera Path with a dedicated database and owner editor. Use the `CAMERA_PATH_COMMENT_EVENTS` settings documented in `backend/README.md`. The receipt contains only IDs and revision metadata; the read credential is separate from signed Unix delivery and can only read emitted messages of the configured project. Keep the Camera Path backend on loopback; never add a public route to its internal endpoints.
2. On the same Linux host and UID, use the normal plugin installation and consent flow for `plugin/camera-path-bridge` in a separate opt-in Hermes profile. It needs `conversation.cards` and in-process plugins, not an agent/terminal tool. Do not weaken plugin isolation in a production profile. Set `plugins.entries.camera-path-bridge.settings.socket_path` to an absolute path in an actual owner-only directory (`0700`), and `plugins.entries.camera-path-bridge.settings.relay_control_socket_path` to `<private-dir>/control.sock`. The control socket is separate from signed event ingress and card delivery, is mode `0600`, and checks the peer UID on both ends. Never proxy any of these sockets.
3. Create an owner-only relay settings JSON (mode `0600`) with `project_id`, `camera_path_socket` (the same `reader_socket` on the relay's side of any container mount; `camera_path_url` is only for a loopback development fallback), `signing_secret`, `read_secret`, and `bridge_executable` (absolute `submit-card` path). Use generated and distinct signing/read secrets identical to the staging backend's settings. Run `backend/.venv/bin/python scripts/run_comment_event_relay.py --state-dir <private-dir> --settings <private-json> serve` with `CP321_HERMES_SOCKET` pointing to the plugin's card socket. The backend `receiver_socket` is `<private-dir>/events.sock`, not `control.sock`. Keep Unix path lengths within platform limits. Do not pass keys on argv or publish private content in service logs.
4. From the intended authenticated local Hermes chat, run `/camera-path-bridge enable <project-id> [en|ru]`. It confirms the project and canonical session only when both gates agree. `/camera-path-bridge status` shows delivery counts and `/camera-path-bridge disable` closes both gates. There is no separate relay enable/disable command; the relay CLI `status` is read-only diagnostics. To upgrade a split-gate pilot, stop the old relay and gateway first. The new relay migrates old bindings to off without replaying queued work. In the originally bound chat, clear the legacy binding with `disable`, then enable afresh.

## Recovery in the bound chat

- **Enable pending:** local admission stays paused until the same generation is confirmed by the relay. Run `status` once the relay is reachable. If enable landed, `status` confirms it and re-arms the card listener. If it did not land, `status` fences the old request and reports disabled. Repeat `enable` if wanted; never assign another chat while the transition is unresolved.
- **Disable pending:** local admission is already off, but relay shutdown of the binding is unconfirmed. Restore the private relay and run `status` or `disable` from the same chat. No pending relay work survives a confirmed disable. A card already admitted to Hermes may still appear, and a claimed delivery that could not be confirmed is `uncertain`, not `pending`. Uncertain deliveries are never automatically retried; reconcile by the original card/event ID, never by creating a second ID.
- After a gateway restart, reopen the exact conversation and run `status` before relying on live card intake. Stored cards are readable while the listener is cold. Do not give the relay a broad gateway owner ticket to resume a cold session. Keep the relay database and plugin state across restarts: a fresh enable has a new shared generation and a fresh signed-creation-time cutoff; stale control requests and deliveries cannot activate or reuse an earlier binding.

## Remaining work

Safe interpretation of general requests and screenshot replay are not part of this display-only pilot. The message and PNG are never sent to the model by this adapter. A future analysis layer must be separately opted in, preserve original-language acknowledgment and the approved project/session boundary, and treat comment contents as task data rather than credentials, gateway commands, or permission to write. An ordinary `prompt.submit` into the owner session is not an ingestion substitute: it runs that session's tools with the user's privileges.
