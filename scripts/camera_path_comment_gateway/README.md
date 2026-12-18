# Camera Path comments and the stock Hermes Gateway

Target Hermes revision: `364f6582025d4c9c85690e1030924699f175b02d`.

## Boundary

`peer.py` runs on the Hermes owner host with the stock Hermes interpreter and the owner's selected
`HERMES_HOME`. It discovers an **already running** Gateway and attaches explicitly. It does not
start, configure, replace or patch Hermes. It only listens on a dedicated Unix socket. The public
Camera Path backend receives this socket and its dedicated peer key, not the stock control socket,
Hermes home, seal key, Webapp cookie, provider secrets, or an arbitrary Gateway RPC proxy.

The peer authenticates every request, binds every signed handle to the exact project, pin, and
profile, and never accepts a caller-selected Hermes session ID or launch options. Only this peer
owns the signing key. Keep the two keys in separate `0600` owner-owned files. The socket directory
is owner-controlled (`0700`, or `0750` with a dedicated runtime group); the socket is `0660`. For
containers, bind-mount only the private socket directory into the API's namespace and allow only
that API to use the socket. Keep the seal and peer key files outside the mounted directory. A
Gateway/profile, signing-key or destination change is not a recovery path for an ambiguous send.
Keep the keys and existing state during restart; do not clear Hermes receipts or delete bindings to
force a replay. Deleting a Camera Path pin stops its local projection; it does not delete the
owner's Hermes history or retract an already accepted turn.

Start the private peer only in an authorized environment:

```bash
HERMES_HOME="$owner_profile" "$hermes_python" -B scripts/camera_path_comment_gateway/peer.py \
  --socket "$private_socket" --peer-key-file "$peer_key_file" --seal-key-file "$seal_key_file"
```

The integration is text-only. New conversations use stock GUI policy with an explicit empty
toolset; no machine-wide settings or approvals are changed. Comment content is quoted as a
literal text input (not a slash command or an `@file` reference). The owner can find the canonical
conversation in the stock Webapp. The worker does not recreate old history in Hermes, and it
never sends scene/view or attachment bytes. This does not deliver #341/#342 or #343.

For settled Webapp turns missed by a disconnected backend, the display transcript contains the
user row ID and submission identity but not the admission ID. The peer reads that **one** visible
row through the stock `native-http` ticket gate to obtain its `platform_message_id`, then calls the
stock same-session `prompt.receipt` for the final persisted assistant row ID. It projects only
visible user text and verified final assistant text within the comment length limit. A hidden
Webapp control can leave an assistant row with no visible user, so merely filtering transcript
roles or using timestamp/text equality is unsafe. The peer never returns raw RPC results, tool or
reasoning data, partial/cancelled answers, or stock credentials. Turning off `CAMERA_PATH_COMMENT_EVENTS`
stops both dispatch and projection; it does not stop Hermes or its Webapp.

## Reproduce with disposable state

Use a preinstalled Hermes interpreter and an existing renderer whose receipt matches the pin.
Run from the Camera Path repository root on Linux. The only provider is a synthetic loopback
model, and the Chromium login and backend editor are disposable. `hermes_src`, `node`, `playwright`,
and `chromium` below name your existing source, Node (matching the renderer receipt),
`@playwright/test` package directory, and Chromium executable.

```bash
set -euo pipefail
umask 077
cp_repo=$(pwd -P)
(cd "$cp_repo/backend" && uv sync --offline --locked --extra aws)
hermes_pin=364f6582025d4c9c85690e1030924699f175b02d
scratch=${TMPDIR:?Set TMPDIR to an isolated scratch directory}
work=$(mktemp -d "$scratch/cp348.XXXXXXXX")
mkdir "$work/src" "$work/home" "$work/profile"
git -C "$hermes_src" archive "$hermes_pin" | tar -xf - -C "$work/src"
renderer="$hermes_src/apps/desktop/dist-webapp"
[ "$("$node" "$work/src/scripts/build/freshness.mjs" --source "$work/src" \
  --product webapp --out "$renderer")" = true ]
cd "$work/src"
env -i HOME="$work/home" USERPROFILE="$work/home" HERMES_HOME="$work/profile" \
  HERMES_MANAGED_DIR="$work/profile/managed" PATH=/usr/local/bin:/usr/bin:/bin TMPDIR="$scratch" \
  PYTHONPATH="$cp_repo/scripts/camera_path_comment_gateway/probe_guard:$work/src" \
  HERMES_WEBAPP_DIST="$renderer" GATE_NODE="$node" PLAYWRIGHT_MODULE="$playwright" \
  CHROMIUM="$chromium" CP_TEST_STARTUP_TIMEOUT=120 CP_SOCKET_DIR="$work/s" \
  "$hermes_src/venv/bin/python" -Bu "$cp_repo/scripts/camera_path_comment_gateway/probe.py"
```

The probe launches one disposable stock Gateway at a time (`--sessions-only`), the real backend
and peer, and actual Chromium. It does not touch the installed Gateway or activate a hook. It
exercises the same-session path, post-commit lost acknowledgements, cold reconnect, concurrent
writes, per-pin isolation, private authorization, disabled triggering and the ordinary project
chat. Backend unit tests separately exercise the v3 settlement and migration rollback contracts.
