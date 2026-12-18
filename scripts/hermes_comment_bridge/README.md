# Camera Path comments in Hermes Gateway

The existing Camera Path outbox and private relay deliver new, committed comments from one operator-approved project and editor. The bridge has two mutually exclusive modes: `cards` (default, the existing display-only #321 pilot) and `gateway` (#329). Gateway mode runs a normal Hermes model turn in a private session per project and pin, replies in the original Camera Path thread, and can look up and reposition existing scene objects. It doesn't write to the Hermes control chat, add/delete scene objects, change Library assets, or require Sculta or the browser renderer. Installation alone does not bind or activate a project. No public webhook or MCP server is needed.

## Local Gateway verification

Use Linux, Python 3.12 for the Camera Path projects, and a separate Hermes checkout at `bfc3c81caa2837c53baa6930c3c9a458b1c0acc0` with its standard Python environment. The harness forks disposable loopback services and scratch credentials; don't point it at a live install. From the Camera Path repo root:

```sh
uv sync --frozen --extra aws --project backend --python 3.12
uv sync --frozen --project integration --python 3.12
uv sync --frozen --project cli --python 3.12 --no-dev
export HERMES_REPO_FOR_TEST=/absolute/path/to/isolated/hermes-checkout
export TMPDIR=/absolute/path/to/private-scratch
"$HERMES_REPO_FOR_TEST/venv/bin/python" -B scripts/hermes_comment_bridge/verify_gateway.py
```

This uses the real private reader/relay, UID-checked key issuer, Gateway, and Camera Path API. A deterministic loopback model chooses the tools instead of using a live model account. It checks two committed position changes and replies in the same thread across a Gateway restart, a separate pin's session, and no work from self-replies or events sent while disabled. It also checks that the model receives the annotation's camera metadata without pixels and that the API position readback precedes the success reply. See `verify_camera_path.py` below for the separate legacy card check. Neither harness exercises a public deployment or the browser UI.

## Set up Gateway mode on a clean host

1. Check out the tested Camera Path revision and install the locked Camera Path dependencies. Start a dedicated Camera Path test API with its own DB, local storage and editor. Follow the [private relay setup](#owner-only-local-setup) below and the `CAMERA_PATH_COMMENT_EVENTS` section of `backend/README.md`. Configure `owner_user_id` to match the editor identity (`editor_username`) that the server permits to emit events. The relay's signing and reader secrets are separate; neither is an API write credential. Bind the relay/private reader to owner-only Unix sockets, not public ingress.
2. Provision an explicitly operator-approved local agent key (#324) with Camera Path's existing UID-checked issuer and `camera-path-agent-bootstrap`, following the [agent-key guide](../../cli/README.md). The issuer's operator grant covers more than object movement; only grant it to a reviewed dedicated service account and keep it outside the model. The adapter exposes only the two project-bound scene tools. Put the raw bootstrap credential file in an owner-only directory and keep it `0600`; use only its absolute path below. Don't use an editor token, place a key in YAML, or share runtime files from another machine.
3. Install `plugin/camera-path-bridge` using Hermes' normal local-plugin installation/consent process in a **standalone, dedicated non-default profile** of the pinned SDK. Configure only its approved model provider and the following settings (paths and identity are examples):

```yaml
gateway:
  standalone: true
  multiplex_profiles: false
  platforms:
    camera-path:
      skip_context_files: true
webapp:
  enabled: true
  host: 127.0.0.1
  port: 9121 # Choose an unused loopback port for this profile.
auxiliary:
  title_generation:
    enabled: false
  background_review:
    enabled: false
memory:
  memory_enabled: false
  user_profile_enabled: false
compression:
  enabled: false
prompt_caching:
  cache_ttl: 'off'
model:
  provider: custom:camera-path-model
  default: approved-model-name
  streaming: false
custom_providers:
  - name: camera-path-model
    base_url: https://model.example.test/v1
    api_mode: chat_completions
platforms:
  camera-path:
    enabled: true
platform_toolsets:
  camera-path: [camera-path, no_mcp]
tools:
  tool_search:
    enabled: 'off'
plugins:
  isolation: in_process
  enabled: [camera-path-bridge]
  entries:
    camera-path-bridge:
      granted_capabilities: [conversation.cards]
      settings:
        mode: gateway
        socket_path: /path/to/private/bridge.sock
        relay_control_socket_path: /path/to/private/relay/control.sock
        api_url: http://127.0.0.1:8000
        api_token_file: /path/to/private/camera-path-agent.key
        owner_user_id: editor@example.test
```

The API origin is a trusted HTTPS origin or a literal loopback HTTP address. Replace the model endpoint and name with the actual approved destination, and configure its credential using Hermes' normal credential setup; don't commit it. The example uses in-process plugin execution in the **dedicated** profile and declares the package's legacy card capability; Gateway turns don't post those cards. Use the standard profile identity with no imported prompts or memory. Leave response streaming, other messaging platforms, MCP servers, profile routing/multiplexing, model fallbacks, and forced coding posture disabled. The adapter checks both profile settings and the effective tool schemas. Run the Gateway as the same owner with its dedicated profile (e.g. `hermes --profile camera-path gateway run`), not in the primary Gateway. Record the exact Camera Path and Hermes revisions you installed.

For first-time Gateway setup use a fresh profile; do not import a prototype transcript containing raw model attachment directives. Provider streaming and response streaming are separate settings. Both must stay off so interrupted raw output cannot bypass text-only handling. The finalized text recorded in Hermes is the text sent to Camera Path: an edit receipt only after verification, or a no-edit receipt with model commentary shown separately.

4. Open that profile's private loopback Webapp with `hermes --profile camera-path webapp`. In a local chat run `/camera-path-bridge status`, then `/camera-path-bridge enable <project-id> [en|ru]` when ready. The local chat is only for control. In a Camera Path comment, write a normal request referring to an unambiguous object and direction. Confirm both the edited object and the reply in that same comment thread. `/camera-path-bridge disable` fences new turns and further writes; it does not undo a mutation already sent. Restart can reattach only a mutually confirmed binding of the same mode. No older comments are executed; a new turn may read earlier thread messages as history.

### Upgrade, rollback, and uncertain work

Disable closes local admission immediately. It confirms only after the relay is unbound and any registered scene edit or thread reply has finished its HTTP send (through response headers, or a transport error). It does not wait for authorization reads, response bodies, or verification readback. If a send outlasts the bounded wait, the bridge reports **Disable pending**; run `status` or `disable` again in the bound chat. A pending send may still reach Camera Path, and an ambiguous transport failure does not prove that Camera Path did not commit it. The bridge never retries or undoes that write on its own.

Disable in the original control chat and confirm the relay is unbound before changing code, versions, mode, publisher, or approved API/model destination. A change to the approved settings also stops an old Gateway binding from resuming automatically. Stop the old Gateway and relay before starting replacements. Do not copy the installed host-only light pilot, reuse its sockets concurrently, or enable both paths. Preserve the relay inbox and the profile's adapter receipt DB and session state. Upgrade from a recorded revision, check `status` while off, and explicitly re-enable only if the operator chooses. For rollback, repeat the same disable/stop sequence, reinstall the previous revision, and use that revision's documented configuration. Do not point an older pilot at a newer active binding or delete queues to force resumption.

For Gateway mode, upgrade the Camera Path producer database through `20261218_0056` and upgrade the relay before enabling. The private reader uses the authenticated publisher recorded when the message was committed. Old rows are not attributed retroactively: they can still be displayed by the legacy card path, but cannot start a Gateway turn.

After an interrupted or ambiguous write, inspect the exact object and original thread using their IDs and the recorded event. Do not resend the old event or retry a relative move against a fresh revision. `status --phases` on the relay CLI distinguishes claimed Gateway handoffs from legacy card completion. A claimed handoff is not a finished turn or a successful edit; an interruption may leave the attempt held without a reply. Avoid logging private comments, images or keys, and keep the Gateway session database/backups private.

## Isolated display-only test (#321)

In production, leave `CAMERA_PATH_COMMENT_EVENTS` unset unless the owner explicitly requests activation. Production reads use a separate owner-private Unix socket; public Camera Path HTTP does not expose the private reader routes, even with its bearer.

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

## Mode boundary

The display-only `cards` mode never sends comment text or images to a model. In `gateway` mode, the approved model provider receives the comment, bounded thread context, and that message's saved `scene_view`, or its frozen annotation view if there is no send-time view. Missing metadata stays missing; the camera from an earlier message is not substituted. Annotation pixels stay in Camera Path and on the private relay path; they are not sent to Hermes' model or an auxiliary provider in this version. Replies are plain text. In neither mode does enabling the relay permit unrelated tools or allow a comment to become a Gateway command. Do not substitute `prompt.submit` into the owner's session; it would use the wrong history and permissions.
