# External agent CLI

On Linux or macOS, install the CLI with `uv sync --frozen --project cli --no-dev` from the
repository root. Use `cli/.venv/bin/camera-path-agent`. For command allowlists,
use the absolute executable path from an administrator-owned installation and
authorize individual subcommands. Keep the executable's Python environment under
the same administrator control.

The administrator sets the destination and key path in
`/etc/camera-path/agent.toml`. Keep the CLI installation and this file outside
the agent's write access. Remote connections use HTTPS. A backend on the same
host can use a literal HTTP loopback address.

```toml
api_url = "https://api.camerapath.dev"
key_file = "/home/camera-agent/.config/camera-path/agent.key"
```

On a remote host, have the editor issue an **Agent** key and place it in the
configured file through a trusted channel. The file belongs to the agent and
has mode `0600`. Use the local bootstrap flow below if the backend is on the
same Linux host. Keep the key out of command text, environment variables and logs.

## Client API commands

Every client operation has a named command matching its OpenAPI `operationId`.
Run `camera-path-agent operations` for the JSON catalogue, or
`camera-path-agent COMMAND --help` for a command's arguments. The catalogue
covers projects, scene objects and points, distance measurements, anchors, trajectories, timelines,
chat, library assets, jobs and viewer settings. Deletions and project resets
require a key with explicit permission from the editor. Use the editor's account tools for login, MFA
and API key management, and a Worker key for the inference protocol.

Commands with a request body take `--json FILE` or `--json -` for stdin. JSON
responses are written to stdout, including `null` for a 204 response. Use
`--with-etag` to receive `{"etag": …, "data": …}` with the response. Errors go
to stderr with a nonzero exit status. Binary responses and event streams are
written as bytes to stdout.

Project writes that require `If-Match` take `--if-match` with the revision or ETag
from the snapshot you inspected. Fetch and inspect a fresh snapshot after a 409
before deciding whether to retry. If a write times out, inspect its state before
retrying because the backend may have accepted it.

For project animation in seconds, read `getCompiledTrajectory --project-id … --with-etag`
and use that ETag with `patchProjectTimeline --project-id … --if-match … --json …`.
For example `{"duration_seconds":12}` changes only the clock. See the
[project timeline contract](../docs/project-timeline.md) for per-track payloads,
explicit removal, and the legacy fallback.

To propose anchors rather than save them directly, read `getCommentSceneDiff`
for the thread and pass this shape to `replaceCommentSceneDiff --project-id …
--pin-id … --json draft.json`. Use its current proposal revision (`0` for a new
draft) and one `create_anchor` operation per anchor in the ordered list:

```json
{
  "revision": 0,
  "operations": [
    {"op": "create_anchor", "data": {"label": "West lookout", "surface_position": [-2, 0, 0]}},
    {"op": "create_anchor", "data": {"label": "East lookout", "surface_position": [2, 0, 0], "lift": 0.5}}
  ]
}
```

`data` uses the ordinary anchor create payload (including optional surface
normal, lift, and lift axis). No anchor ID or project `If-Match` is submitted.
This command publishes only a draft; an editor must review and Apply in the UI.

```sh
camera-path-agent listProjects
camera-path-agent listSceneObjects --project-id "$PROJECT_ID" --with-etag
camera-path-agent uploadLibraryAsset --file chair.ply
camera-path-agent createSceneObject --project-id "$PROJECT_ID" \
  --if-match "$ETAG" --json scene-object.json --with-etag
```

Set `ETAG` from the listing above and supply the uploaded asset's `id` as
`library_asset_id` in `scene-object.json`. Scene edits can also use
`updateSceneObject`, `createScenePoint`, `createAnchor`, `createSplineSegment`
or the named timeline commands. Upload commands accept optional metadata from
`--json FILE`, including a name, format and tags. File commands include
`uploadChatAttachment` and `downloadLibraryAsset --asset-id "$ASSET_ID" > asset.ply`. Other commands
that return bytes include `getChatAttachmentContent`, `getJobImage` and
`streamJobStatus`.

To author a world-space distance, read the project's current revision with
`listDistanceMeasurements --project-id "$PROJECT_ID" --with-etag`. Then use:

```sh
printf '%s\n' '{"start":[1,2,3],"end":[1,5,7]}' |
  camera-path-agent createDistanceMeasurement --project-id "$PROJECT_ID" \
    --if-match "$ETAG" --json - --with-etag
```

Use the returned `id` as `--measurement-id` with `getDistanceMeasurement`,
`updateDistanceMeasurement`, and `deleteDistanceMeasurement`. Edits take only
`start`, `end`, and/or `tint`; delete needs the existing destructive grant. The API
supplies `distance_m` and `midpoint` using nominal world units, not physical calibration.

Private comment thread, workflow and annotation operations are marked `self-issued-local-client`
in `operations`. They require an active local issuer key; an editor-issued API key cannot use
them. Message and screenshot deletes additionally require the operator's destructive grant.
`convertSceneMarker` remains `approved-local-agent` and always needs that grant. Fetch a thread
with `--with-etag` before changing it, and reuse the same key, client message ID, payload and
original or current ETag for a reply retry. `getCommentAnnotationImage` writes the PNG to stdout.

When the OpenAPI contract changes, rebuild the catalogue from the repository
root with `python cli/generate_agent_operations.py`.

## Submit a job

Create a job definition in a JSON file. The Job API execution skill and OpenAPI
describe the pass types and named outputs. [Job execution skill][job-skill]

```json
{
  "name": "Generate a chair image",
  "definition": {
    "schema_version": 1,
    "passes": [
      {"type": "generate_image", "id": "image", "input": {"prompt": "A wooden chair"}}
    ]
  }
}
```

Run `createJob` first and set `JOB_ID` to the `id` returned in its response.

```sh
camera-path-agent createJob --json job.json
camera-path-agent startJob --job-id "$JOB_ID"
camera-path-agent getJob --job-id "$JOB_ID"
```

`create job.json`, `start "$JOB_ID"` and `status "$JOB_ID"` remain available
as shortcuts.

## Local key issuance on Linux

Use separate Linux users for the backend services and the agent. Apply
`uv run alembic upgrade head` and initialize the editor before provisioning.
Start `camera-path-agent-issuer` as a separate backend service with the same
private settings and database as the API. Pass the agent's non-root numeric UID.

Create a socket directory such as `/run/camera-path`, owned by the issuer's
service user with mode `2750` and a group shared with the agent. The set-group-ID
bit gives the socket the directory's group. The issuer creates a `0660` socket
and checks the connected process's UID. Only the backend service account needs
access to the database and signing secret.

```sh
camera-path-agent-issuer --agent-uid "$(id -u camera-agent)" \
  --socket /run/camera-path/agent-keys.sock
```

Run the following separate bootstrap tool as the authorized agent user on the
backend host. It uses the Unix socket and needs no Camera Path login or existing key.
It saves the newly issued key at the given path without printing it. The parent
directory belongs to the agent and has mode `0700`.

```sh
camera-path-agent-bootstrap --socket /run/camera-path/agent-keys.sock \
  --key-file /home/camera-agent/.config/camera-path/agent.key
```

Repeated bootstrap calls keep an existing valid-format file. Use `--rotate`
before the 30-day expiry or after editor credential changes, key loss or a failed rotation. A successful
issuance replaces the prior managed key for that UID. The editor can revoke the
managed key in **Profile & settings → API keys**. To cut off the agent's access,
stop its issuer or remove the UID from the deployment first, then revoke the key.
If an issuer was killed and its socket file remains, confirm the service has
stopped before removing the stale socket and restarting it.

### Operator-approved destructive permissions

Local agent keys are non-destructive by default. To explicitly approve destructive
client API operations (for example deleting a comment pin), the operator can add
`--allow-destructive` to the **backend issuer's** service command for the designated
UID:

```sh
camera-path-agent-issuer --agent-uid "$(id -u camera-agent)" \
  --socket /run/camera-path/agent-keys.sock --allow-destructive
```

Keep the issuer's service definition, database, signing secret and socket directory
under the operator/backend service account's control; the agent must not be able
to edit or restart the issuer with different arguments. Run only one issuer per
authorized UID. Restart the issuer with the approved setting, then run the ordinary
bootstrap command as the agent with `--rotate`. Enabling the setting never elevates
an existing key. It is not a bootstrap option or a socket/API request parameter.

The new key has the normal 30-day TTL and replaces the old key. The editor can
inspect its UID, expiry and destructive permission under **Profile & settings →
API keys**. The permission covers destructive operations already available to
agent keys, not editor-only account or API-key management; revision checks (such
as `If-Match` when deleting a comment pin) still apply. Do not copy the raw key
into a chat, terminal output or logs.

To withdraw destructive permission while keeping ordinary agent access, remove the
issuer flag and restart the service for the same UID. Before accepting requests,
the issuer clears the destructive permission on that UID's existing managed key;
future rotations will also be non-destructive. To retire the key entirely, revoke
it in **Profile & settings → API keys**. Stop the issuer first if further issuance
must be prevented. When changing or removing the designated UID, stop its issuer
and revoke that UID's old managed key before starting the replacement service.

#### Rollback or unsuccessful issuer restart

The API authorizes the persisted API-key record, not the running issuer. Stopping
the issuer, rolling its executable back to a version without this feature, or a
failed restart without the flag does **not** by itself clear a previously granted
key. Do not rely on an issuer startup to revoke access during a rollback.

1. Stop/disable the issuer to prevent another rotation with the grant, and pause
   the affected agent (including its outstanding destructive work).
2. With a signed-in editor session, identify the managed key by its UID in
   **Profile & settings → API keys** (or `GET /api/v1/auth/api-keys`). Revoke the
   key using that UI or `DELETE /api/v1/auth/api-keys/{key_id}` and confirm the
   key ID is absent from the editor's list. Do this before rolling back whenever
   possible; if a restart or rollback has already failed, do it immediately
   while the API is available. If the API is unavailable, keep the agent and
   issuer stopped until revocation can be performed. Repeat verification after
   any database restore, since the restored database may contain old keys.
3. Before allowing the agent to resume, verify that the *previous* key receives
   `401 Unauthorized` at a client-authenticated endpoint. A non-mutating probe
   is `POST /api/v1/jobs` with JSON body `{}` and that key as its bearer token:
   the required `definition` is absent, so a valid key gets a validation error
   (`422`) without creating a job, whereas a revoked key gets `401`. Do not put
   the token on the command line, print it, or use a public GET or an editor-only
   route for this check. Use a client reading the private key file. If the probe
   does not return `401`, keep issuance/agent access stopped and investigate.
4. Only then restart the issuer without `--allow-destructive` (or its previous
   non-destructive version), rotate the local key if ordinary agent access is
   desired, and confirm the new key is non-destructive in the editor's list.

**Revocation boundary:** Changes to the key record take effect for subsequent
authorization checks. They do not cancel already authorized in-flight requests
(including chat actions) or jobs which have already been submitted or queued.
Review and cancel outstanding work separately using the existing editor controls
before resuming automation; a successful key revocation is not a job rollback.

[job-skill]: https://api.camerapath.dev/skills/camera-path-job-execution/v1/SKILL.md
