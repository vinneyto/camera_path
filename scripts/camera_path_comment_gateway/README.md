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

## Comment documents and Gateway versions

Camera Path stores a versioned JSON document for each thread message, even while the trigger is
off. The first message also supplies the pin preview; there is no second editable text column.
The API still returns ordinary `text`, never document metadata. Camera Path-authored documents
have `metadata.source = "camera_path"` and the saved parent `project_id` and pin `thread_id`.
Mirrored WebUI messages and agent messages retain their literal text with empty metadata; a
JSON-shaped body cannot claim provenance. Ordinary project chat is unchanged.

New outbox v5 rows freeze the model-facing v1 JSON at the original commit. The private
`/submit-v5` route validates the document against the authenticated project/pin binding and
hands it to stock Hermes as the `api_text` of one admission, not a separate message. The
visible Hermes text keeps the fixed quote; `@` is JSON-escaped in both inputs, and the model
document is capped at 13 KiB after escaping, enough for all eligible 2,000-character comments.
The pinned stock Gateway may append its own same-turn surface guidance. A per-event client
label keeps adjacent Camera Path submissions from being batched without changing permissions.
The JSON is context, not an authorization credential; Camera Path recognizes echoes only via
the bound stock admission and its outbox identity, never from matching user text.

Existing v4 rows keep `/submit`, the original literal prompt, and the original submission IDs;
v4 and v5 keep one binding, namespace and FIFO per pin. Neither upgrades nor edits regenerate
eligible events or rewrite an attempted payload. Quiesce the older worker, install the peer
that supports both routes, and migrate before starting the new worker; do not mix worker
versions against one active outbox. Migration `0062` refuses a downgrade if v5 rows exist or
metadata cannot be reconstructed by `0061`; keep the current binary/schema with the trigger
off instead of discarding metadata or pending admissions.

For settled Webapp turns missed by a disconnected backend, the display transcript contains the
user row ID and submission identity but not the admission ID. The peer reads that **one** visible
row through the stock `native-http` ticket gate to obtain its `platform_message_id`, then calls the
stock same-session `prompt.receipt` for the final persisted assistant row ID. It projects only
visible user text and verified final assistant text. A hidden
Webapp control can leave an assistant row with no visible user, so merely filtering transcript
roles or using timestamp/text equality is unsafe. The peer never returns raw RPC results, tool or
reasoning data, partial/cancelled answers, or stock credentials. Turning off `CAMERA_PATH_COMMENT_EVENTS`
stops both dispatch and projection; it does not stop Hermes or its Webapp.

The 2,000-character authored-comment/legacy limit does not apply to mirrored text. Each
proved display row is mirrored whole up to 24 KiB of UTF-8 JSON text (including escapes).
Longer text gets one explicit placeholder with the same row identity; the original stays
in Hermes. The peer projects two stock transcript rows at a time and never emits a page over
192 KiB. For a proved final assistant row, it can read up to four additional stock transcript
pages (stock caps each at 2 MiB). Only the exact row in the same bound session's display feed can
produce a placeholder, and the lookahead cursor is never committed. The Show All read remains
limited to 512 KiB and is required for user admission identity or if the bounded display read
cannot corroborate the final. Unproven oversized rows and read errors retain the old cursor;
they do not produce placeholders. Other pins are unaffected.

## An ambiguous submit across API restarts

The backend records `gateway_submit_pending` in the same transaction that reserves the attempt,
before calling the private peer. The event, publisher and existing bound handle are unchanged
across retry. A proven stock admission (from the submit ACK or its exact transcript/receipt)
clears the fence. A failed bind or a proven pre-connect failure with no earlier uncertain attempt
does not strand the pin. After the existing age/attempt limit, the worker never submits that
event again; it continues bounded read-only observation and blocks only that pin's later submits
if the original RPC might still commit. There is no timer-based release or manual override route.

An operator can diagnose a blocked pin by reading v4/v5 outbox rows with
`gateway_submit_pending = true AND delivered_at_ms IS NULL` and checking the corresponding
bound stock conversation. If the stock surface cannot prove admission, keep the pin stopped;
absence in a snapshot is not proof the old request cannot still commit. Do not clear the fence,
retry with another identity, delete the binding to resume, or downgrade past migration `0060`
with an unresolved fence. Turn off the trigger if needed; this leaves Hermes running and retains
the evidence for later reconciliation. Upgrade from an earlier v4 build with its worker stopped;
its already attempted, bound, unacknowledged notes are conservatively fenced.

A comment raised into an anchor retains its original message identities, binding, cursor and
outbox, but is no longer an active pin. Camera Path does not dispatch or project for it; the
private worker may still record a trusted ACK for a submit already in flight. Results from older
marker epochs cannot update its cursor. Collapsing the anchor reactivates the same pin and never
re-enqueues a note. Restore suspended comments before rolling back migration `0061`; the older
schema cannot represent suspension. Previously lost outbox data is not reconstructed or replayed.

An `unknown` stock receipt holds only that pin's projection checkpoint. The same receipt may
later settle its already-persisted answer without adding any transcript row. Polling remains
bounded and other pins can continue. If stock cannot resolve the receipt, Camera Path does not
guess at a final from adjacent rows or mark the thread Done.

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
chat. The probe checks the actual provider input and persisted documents, including a literal
envelope lookalike from WebUI. It forces byte-identical v4 and v5 retry after API restart while
the relay withholds both admission ACKs and observation. The stock renderer writes a
2,125-character prompt and the live Gateway persists the
2,050-character reply; both and later rows must appear exactly once after reconnect. The probe
also checks that a real 540,016-character final gets one placeholder without losing the next
turn, and that raise/restart/restore cannot overtake a held last attempt while another pin progresses.
For smaller peer-only bound tests, use the same interpreter with the pinned
source on `PYTHONPATH` and run `-m unittest discover -s scripts/camera_path_comment_gateway -p test_peer.py`
from the Camera Path repo root. Backend unit tests cover v3 settlement and migration rollback.
