# Camera Path backend

Async Python backend for authoring semantic 3D camera trajectories. It stores path anchors,
Catmull–Rom and spiral segments, world-space camera targets, a speed graph, a camera-direction
graph and a local orientation track. Every path is compiled to a client-neutral sequence of cubic
Bézier curves.

Project chat calls narrow in-process tools through the OpenAI Responses API. The agent receives
saved conversation history and current project state, then atomically creates, updates or deletes
individual objects.

Projects, anchors, scene points, trajectory segments, timelines, and chat messages are stored in
separate SQLAlchemy tables. Small polymorphic resource values remain JSON payloads inside their
own rows, while ownership, order, and references are relational. Development uses SQLite at
`~/.camera-path/camera_path.sqlite3` by default, preserving the previous backend location. Set
`CAMERA_PATH_DATABASE_URL` to another async SQLAlchemy URL. Writable file-backed SQLite
uses write-ahead logging (WAL) so revision-consistent read snapshots do not block unrelated
writes. Keep the database on a writable local volume and use SQLite's backup API (as the
release script does), not a live copy of just the `.sqlite3` file. In-memory databases keep
SQLite's memory journal.

The HTTP routers depend on domain-specific services. Each resource repository combines its
contract and SQLAlchemy implementation in one class. The compatibility `ProjectRepository`
assembles the legacy aggregate while the frontend migrates to resource requests.
Declarative ORM records live separately from the Pydantic domain/API models. Tests inject a
repository backed by a temporary database through `create_app()`.


Scene Undo/Redo tracks replayable scene edits, not comment or Library history.
Project reset and Apply that combines scene edits with a private pipeline draft
clear both stacks for the whole project in the operation's transaction. A
pipeline-only Apply does not clear scene history. Undoing a structural proposal
restores it for review; if the same projection cannot be verified against the
restored scene, the proposal must be reviewed again before Apply.

The placement-incarnation migration (`20261230_0088_scene_incarnation`)
also upgrades SQLite databases already on Draft revision
`20261230_0087_scene_history`. It preserves saved scene and history rows;
earlier placement edits without a recorded lifetime cannot be replayed safely
and return a conflict. Undo and Redo also verify the original parent lifetime
on both sides of any recorded parent link. An older step without parent evidence
can still replay when it does not depend on a parent or the same entry proves
the required lifetime; it cannot attach to or detach from a replacement based
only on the public ID. Seconds Camera Aim and depth-of-field replay follow the
timeline PATCH rule: a retained key may keep its own missing point reference,
but a new or changed reference must resolve to a scene point.

A rejected replay leaves the scene, revision and both stacks unchanged. The
checks require no history backfill or schema change. An Alembic downgrade
to `0087` is supported only when no new-format history remains. Do not start the
older Draft against a database with newer history; use a pre-upgrade backup if
rollback is required.

### Duplicate a saved project

`POST /api/v1/projects/{project_id}/duplicate` accepts an editor session or agent
API key, the source's `If-Match` revision, and `{"request_id":"<client UUIDv4>"}`.
You can supply `name`; otherwise the server uses the saved source name plus
` (copy)`, shortening the base if needed. The returned metadata and ETag are
for the copy, which starts at revision zero. The public scene reuses the saved
public Library files. Comments, pending proposals, chat, jobs, undo history,
and credentials are not copied.

If the response is lost, resend the original request body and `If-Match` with
the same actor. An exact replay returns the same copy's current metadata, even
after a source edit. A different request or a deleted copy cannot silently reuse
that receipt. The source's deletion removes its receipts without deleting its
copies; a copy's deletion leaves a tombstone until the source is deleted. This
additive migration refuses schema downgrade while any receipt is retained.

## Source layout

The public resource API is composed in `src/camera_path/routers/resources/__init__.py`.
Each domain owns its request handlers (projects, anchors, scene points, trajectory,
seconds timeline, individual camera tracks, chat and events). Keep new handlers
in the relevant router rather than in the composition entrypoint.

Model definitions live in `src/camera_path/models/` (scene, camera, timeline
tracks, timeline envelope, trajectory, project, chat and common primitives).
Existing `from camera_path.models import ...` consumers remain compatible; new
implementations should import types from the owning domain module. Changes in
module layout alone must leave the published OpenAPI schema unchanged.

## Run

```bash
cd backend
cp .env.example .env
uv sync --frozen
uv run alembic upgrade head
uv run uvicorn camera_path.api:app --reload --no-proxy-headers
```

For a different development database:

```bash
CAMERA_PATH_DATABASE_URL=sqlite+aiosqlite:////absolute/path/camera_path.sqlite3 \
  uv run alembic upgrade head
```

The second migration reads the current snapshot from the previous `projects` /
`project_snapshots` schema and writes it into normalized resource tables. Older undo/redo stacks
are intentionally discarded; CP-41 and CP-42 introduce the replacement command-based history.

### Project viewport appearance

`GET /api/v1/projects/{project_id}` returns `viewport_appearance` with the project revision.
`PATCH` on the same URL with the current `If-Match` can update the name or patch presentation:

```json
{
  "viewport_appearance": {
    "background": { "light": "#d8c8b7", "dark": null },
    "vignette": { "enabled": true }
  }
}
```

Use six-digit sRGB hex colors. Omit a key to leave it alone; set a theme color to `null` to
restore the existing theme backdrop. A skybox still takes precedence over that solid color.
The vignette defaults to disabled, with `size: 0.38`, `intensity: 0.22`, `softness: 1`, and
`tint: "#3b2e25"`. Its three numeric values range from 0 to 1. `vignette: null` resets only
the vignette; `enabled: false` retains the authored parameters. Neither setting changes the
application theme, preferences, lighting or scene objects.

For comment review, use `{"op":"set_viewport_background","changes":{"light":null}}` or
`{"op":"set_viewport_vignette","changes":{"enabled":true}}` in the existing scene proposal.
Each uses the same patch rules and may be submitted alone or alongside other operations.
Replace only saves a draft. The editor's explicit Apply is guarded by the reviewed project and
proposal revisions and commits the settings and Apply receipt together.

Migration `20261227_0072` is additive and leaves predecessor project rows at defaults. Deploy
the migration and API before the new client; wait for the compatible client before publishing
appearance proposals. Old clients do not review these operations, and a predecessor backend cannot
decode pending appearance operations. Do not treat code-only API rollback as a writable proposal
rollback with such drafts present. Schema downgrade refuses to drop authored settings or leave
unsupported pending appearance commands behind.

### Scene object groups

Under `/api/v1/projects/{project_id}/scene-objects`, `POST /group` accepts two or more
distinct saved spatial `object_ids` and an optional `name` (defaults to `Group`). It returns
the new container as `201`. `POST /{object_id}/ungroup` takes no body and returns `204`.
Both operations require the current project `If-Match` and advance its `ETag` once.
Editor sessions and agent keys can group; ungrouping requires the destructive agent grant.
Refetch the scene object list for the new hierarchy. There is no Library entry for the group.

The group goes under the nearest ancestor that contains all selected top-level placements,
or at the scene root. Selecting a descendant together with its ancestor leaves that descendant
under the ancestor. The new group starts visible and prefers a translation-only pivot at the first
moved object's origin in saved sort order. If needed, it tries the destination origin and a bounded
set of old parent origins, preferring exact world origins to roundoff. Ungrouping removes just the
container and promotes its direct children to its parent or root. Both operations preserve moved
objects' world transforms and effective visibility, their IDs and subtrees, and their exact Library
asset/file references.
If the operation cannot reproduce the saved world pose, including at a descendant,
within binary64 roundoff relative to that placement's basis, it returns `422` without changing
the scene or revision.
When a hidden ancestor is removed from the path, the moved object's own visibility retains
that masking. Empty groups may be deleted; ordinary DELETE refuses to delete a nonempty group.

The scene list returns `group: true` for containers. Only `parent_id` defines membership.
Skyboxes and ambient/directional lights are nonspatial root objects and cannot be grouped.
Point lights are spatial leaves. Ordinary placement/PATCH can put a point light directly in a
group or at the root; ungrouping promotes a point light to the group's parent regardless of
whether that parent is itself a group. Render its position and visibility through the same
ancestor chain as other spatial placements. Groups and lights contribute no project geometry bounds.

`local_matrix` is either null (use existing `position`, `quaternion`, and `scale`) or the
authoritative local affine matrix. Its 16 finite numbers are column-major, `M[row + 4*column]`,
with last row `[0, 0, 0, 1]`, an invertible linear part and a numerically usable finite inverse.
Compose the complete parent chain
without decomposing matrices into TRS; in particular, rotated nonuniform ancestry can produce
shear. On matrix-backed objects `position` mirrors the translation, and quaternion/scale are
legacy values, not a reconstruction of the matrix. Groups accept ordinary `name`, `visible`,
`sort_order`, `parent_id` and transform patches; `group` itself is immutable. Ordinary
parent-only PATCH preserves the local transform, not the world transform. Create or PATCH a
spatial placement using either `local_matrix` or legacy TRS. For a matrix-backed object, use a
replacement `local_matrix` for transform edits; null and legacy TRS edits are rejected on PATCH.
Legacy TRS objects continue to accept ordinary TRS edits.

Migration `20261226_0070` preserves existing rows, parent links, Library files and comment
associations. Its schema downgrade refuses to discard saved groups, affine transforms or
nested point lights. An older client that ignores matrix-backed transforms cannot render an
edited scene faithfully; roll the server and renderer out together before enabling group writes.

### Distance measurements

Under `/api/v1/projects/{project_id}/distance-measurements`, `POST` creates a measurement,
`GET` lists them, and `GET`, `PATCH` and `DELETE /{measurement_id}` operate on one saved ID.
Create with `{"start":[1,2,3],"end":[1,5,7]}` and optionally a `tint` in `#RRGGBB` format.
Endpoints must be distinct finite 3D points in project world coordinates. Patch either or both
endpoints or the tint; `{"tint":null}` clears the tint. The server assigns a stable `id` and
returns `project_id`, `start`, `end`, `tint`, `distance_m` and `midpoint`. In this example
`distance_m` is `5` and the world-space `midpoint` is `[1,3.5,5]`. Render the returned values;
do not submit a distance, label, or label position in a write.

The unit convention is **nominal 1 world unit = 1 metre**. There is no project-wide physical
calibration; Library and scene placement scales are transforms, not calibration. Length and area
use the same world-to-metric conversion (`m` and `m²`, respectively).

Reads are public like scene-object reads. Editor sessions and agent keys can create and update;
agent deletion requires the existing destructive grant. All successful responses have the
project `ETag` (including `204` on delete). Writes require `If-Match` and advance the shared
project revision atomically; rejected writes do not. Project reset and deletion remove its
measurements. The SQLite schema downgrade refuses to discard saved measurements.

### Area measurements

`/api/v1/projects/{project_id}/area-measurements` supports the same create, list, get, patch, and
delete flow and the same project `If-Match`, permissions, and `project-revision` SSE as distance.
Create with `{"vertices":[[1,2,3],[4,2,3],[4,5,7],[1,5,7]]}` for a tilted 15 m² rectangle. The
optional `tint` is `#RRGGBB` or `null`. Patch the entire `vertices` ring, the `tint` (null clears
it), or both. The server assigns a stable `id` and preserves the exact vertex coordinates and order.
Coordinates use finite binary64 numbers. JSON integer tokens must be exactly representable in
binary64; otherwise the write returns `422` with the offending coordinate. Decimal and exponent
tokens retain normal binary64 parsing.

Submit 3–128 distinct, finite world XYZ vertices in boundary order. The ring is implicitly closed;
do not repeat the first vertex. Either winding and concavity are allowed, but holes, overlaps,
crossings, edge touches, and degenerate rings are not. Planarity allows a maximum orthogonal
residual of `1e-8 * extent` from the reference plane, with no absolute allowance. The extent is the
farthest distance from the lexicographically first vertex; the reference plane follows that longest
direction and the point farthest off its line. Projected resolution for separation, contact, and
triangle altitude is `1e-12 * extent`. Accepted vertices are not snapped or reordered. Unresolvable
geometry returns `422` with an explanation and leaves the prior measurement and revision unchanged.

Responses include `id`, `project_id`, `vertices`, `tint`, and three server-only values: `triangles`
(triples of zero-based indices into `vertices`, retaining ring winding), `area_m2` (sum of 3D
triangle areas in nominal square metres), and `anchor` (world XYZ whose projection is strictly
inside the outline). Do not send derived values or label text in writes. Agent CLI operation names
are `createAreaMeasurement`, `listAreaMeasurements`, `getAreaMeasurement`, `updateAreaMeasurement`,
and `deleteAreaMeasurement`. Project reset removes that project's rings in its existing transaction;
project deletion cascades. The area migration refuses to downgrade while saved rings exist.

### Standalone scene text labels

Use [scene text labels](docs/scene-text-labels.md) to author plain text or safe Markdown at an
independent world point with the project-scoped API and agent CLI. Line mode, fixed width, and
optional internal scrolling are saved per label. Labels do not create measurement geometry.

### Comment pin threads

Under `/api/v1/projects/{project_id}/comment-pins`, the public pin list returns
`{id, position, text, status, scene_object_id}`. The `text` is the first note only. The existing
`POST`, `PATCH /{pin_id}` and `DELETE /{pin_id}` keep their permissions and `If-Match` behavior.
Creating a plain pin creates its first message. `PATCH /{pin_id}` accepts one or more of `text`,
`position` and `scene_object_id`; omit unchanged fields, or use `scene_object_id: null` to clear
the association. A text change edits the first message without touching replies. Use the thread
workflow route to change status.

These private routes accept either an editor session or a key bound to the existing local issuer.
The operator's destructive grant is required for key-authenticated `DELETE` requests, not for
reads or reversible mutations. Other agent keys and worker keys cannot use the private routes.

See [Comment events](docs/comment-events.md) for the receive-only WebSocket, client recovery
rules and opt-in same-origin ingress.
See [private original files](docs/comment-file-attachments.md) for the `file_attachments` field,
private Library access and the distinction from the existing annotated screenshot.

| Route | Body | Response |
| --- | --- | --- |
| `GET /{pin_id}/thread` | — | `200 {pin, messages}` in posting order |
| `POST /thread` | `{position, text, client_message_id, scene_object_id?, attachments?, file_attachments?, linked_project_id?}` | `201 {pin, message}` |
| `POST /{pin_id}/thread` | `{text, client_message_id, attachments?, file_attachments?, linked_project_id?}` | `201 {pin, message}` |
| `PUT /{pin_id}/thread/workflow` | `{status: "not_in_progress"}`, `{status: "in_progress"}`, or `{status: "done", solution: string}` | `200` with the updated pin |
| `PATCH /{pin_id}/thread/messages/{message_id}` | `{text}` | `200 {pin, message}` |
| `DELETE /{pin_id}/thread/messages/{message_id}` | — | `204`; delete the pin to remove the first note |
| `POST /{pin_id}/thread/messages/{message_id}/annotation` | Annotated PNG object below | `201 {pin, message}` |
| `DELETE /{pin_id}/thread/messages/{message_id}/annotation` | — | `204`; screenshot removed, message retained |

Every message has `{id, text, created_at, edited_at, is_solution, author_id, attachments, annotation}`.
Messages with private originals also return `file_attachments`.
`linked_project_id` adds one reference to another readable project without granting access to
it or copying anything. The full message and its receipts return `linked_project: {project_id,
name}` only while that project's metadata is readable. Its name is resolved on read; deleted
targets and legacy messages omit the field. The public first-note projection is unchanged.
Roll out the upgraded backend before exposing this composer option: older backends reject a
submission containing `linked_project_id`, and older frontends ignore `linked_project`.
`author_id` is the verified editor or key owner's stable user ID (`GET /api/v1/auth/session`
returns `user_id`); it is `null` for unknown historical authors. Editing text does not change
authorship. Timestamps are Unix milliseconds; the original time of a migrated first note is
unknown. Thread messages and solutions submitted with a local key, and standalone-anchor notes
created with an approved local key, expose the compatibility `author_kind: "local_agent"` flag.
The API does not expose a key ID or host UID.
Extra submission and edit fields are rejected, including caller-supplied authors. All writes
require the project's `If-Match` and return its `ETag`. To retry a message submission, send the
same UUID `client_message_id`,
the identical normalized payload and the original or current ETag, using the same actor (the
same API key for an agent). The server returns the saved
IDs and current state without appending again. Changing the payload or target for the same ID
or retrying with another actor's ID conflicts; retrying after message/pin deletion or project reset
returns `404` and cannot restore history.
Pin deletion and project reset remove messages; project deletion also removes submission receipts.

For a signed-out view of a publicly readable project, `GET /{pin_id}/public-thread`
returns saved messages in posting order without editor identities or replay metadata. The
returned screenshot and original-file paths are scoped to that project's exact active pin
and message. They stop working when the live association or project access is lost. No
anonymous access is added to the private Library originals, editors' thread routes, or writes.

Both creation routes accept an optional `scene_object_id`. It identifies the placed instance in
this project, not its Library asset. An unknown or out-of-project ID conflicts. Omission and `null`
are equivalent, including for retries created before 0048. Ordinary instance deletion clears the
ID and preserves the pin and its thread; moving the instance does not move the world-space pin.

#### Reviewable scene diffs

`GET` and `PUT /{pin_id}/thread/scene-diff` use the same private comment auth policy.
`GET` returns `state`, `revision`, `operations`, `receipt`, and `proposal_id` when linked.
An untouched pin returns `none` with revision `0`; `PUT {revision, operations}` creates a
proposal at `0` or replaces the shared ordered draft using its current proposal revision, not
the project ETag. `PUT` type-checks 1–64 operations in at most 64 KiB;
it does not mutate the canonical scene or workflow. The operation variants are `create_model`,
`update_model`, `delete_model`, `create_light`, `update_light`, `delete_light`, `set_skybox`,
`group_objects`, `ungroup_objects`, and `decompose_glb`.
See the generated OpenAPI components for their typed fields and exact file references.

`POST /api/v1/projects/{project_id}/comment-scene-diffs` with `{pin_ids, operations}` uses the
same editor or self-issued local comment-client permission. It returns `201` with the single
draft at revision `1`. All 1–64 distinct pins must already be active, unlinked, and in the URL
project. A missing, foreign, or suspended pin returns `404`; an existing link returns `409`.
There is no partial linking, pin movement, change to a pin's `scene_object_id`, or revision
advance. Each linked thread is a peer: its existing GET, PUT, and editor Apply resolve the
same proposal. Private and public pending discovery list it once, with its stable `proposal_id`
and the sorted active `pin_ids`. The singular `pin_id` field remains as a compatibility route
selector, not an owner or a stable proposal identifier. Use the actual selected pin for thread
operations. Authoring and Apply invalidate the affected active threads after commit.

`group_objects` takes a fresh UUIDv4 as `object_id` and two or more distinct placement IDs
as `object_ids`; `ungroup_objects` takes the group placement ID. Both use the same hierarchy
implementation as the direct scene API. All commands see the results of earlier commands in
the same draft. A proposal may not ungroup a container linked to an active or archived comment.

`decompose_glb` takes an exact GLB placement ID; optional zero-based `scene_index` and
`wrapper_node_index` select the source scene or an explicit wrapper. A draft may decompose
one source within the 128 MiB source and 256 MiB output budget. The command keeps the source
placement ID as a transform-only group, preserving its original children and marker links.
Each new part uses its exact output file and the converter's root-relative matrix once.
Publishing commits one complete managed Library item with the part files and immutable
provenance, together with the draft. It does not write the scene, change source bytes, or
regenerate files at Apply. Ready derived items have the same Library read policy as other
ready GLBs. Pending preview URLs still require the exact public project, active draft and file.

A structural draft resolves its ordered commands in a rolled-back savepoint before publication.
The authorized draft and public discovery return `projection` with `scene_revision`, exact
`upserts`, `removed_object_ids`, and `required_files`. Keep the saved scene for Before; for After,
replace these rows over that same revision (not over another proposal) and use only exact file
references, not locally computed transforms. Projection rows contain no file download URLs.
Structural dependency conflicts prevent publishing, or produce `projection: null` if dependencies
change later; replace the draft for a fresh review. New placement IDs needed by the ordered replay
must still be free globally, even if an earlier create is removed again before the final After.
If another project occupies that ID, the projection and its exact preview URLs are unavailable
and Apply rejects the draft. A GLB decomposition also requires the exact source file incarnation:
deleting and regenerating the source does not restore the old preview or make it applicable, even
when file IDs and bytes match. Ordinary drafts omit `projection` and keep their existing Apply-time
validation. Comments that do not alter the graph or its dependencies do not invalidate the
projection, but the reviewed project revision for Apply must still match.

Only an editor session can `POST /{pin_id}/thread/scene-diff/apply` with `{proposal_id, revision}`
and the strong project `If-Match` from the exact canonical scene reviewed. Older clients may omit
`proposal_id` and use the exact revision of the proposal linked to the requested pin. A stale
proposal or scene, invalid dependency, or incompatible reference aborts the transaction. An
`update_light` whose settings do not match the saved light subtype returns `409` at Apply; a malformed light payload
still returns `422` when saving the draft. Apply commits the scene and receipt together.
It returns `{revision, reviewed_scene_revision, applied_scene_revision}`
and the applied revision as `ETag`. The identical reviewed pair replays that receipt without
a write; refetch the current canonical scene instead of treating the receipt ETag as current.
Apply cannot be undone through this API and no longer retains the draft operations. It hides
all linked pins from the ordinary marker list; their authorized threads, workflows, and
attachments remain available. Deleting a pin never deletes its proposal; converting a pin to an
anchor suspends that pin's proposal access until restored. Remaining active peers retain access
to the draft or receipt. Project reset and deletion clear project proposal state. Neither
messages nor workflow updates run Apply.

`GET /api/v1/projects/{project_id}/public-comment-scene-diffs` exposes read-only
discovery for a publicly readable project. It includes active drafts and only the
ready, typed files they reference. Follow the returned same-origin preview URLs;
each request checks the current project, pin, proposal revision and file. No
detached storage URL is issued, and the preview GETs never edit the saved scene.

**Upgrade and rollback:** stop old backend writers and back up SQLite before applying migration
`20261227_0073`. It moves legacy draft and receipt rows with their exact revisions and JSON,
using the legacy pin ID as the stable proposal ID and linking that pin. Do not start predecessor
code on the upgraded schema; there is no writable mixed-backend window. A schema downgrade can
restore the old table only if every proposal still has exactly one link with its own legacy pin
ID. The downgrade fails before schema or data changes on shared, newly keyed, or orphaned
proposals, including applied receipts. If fenced, keep the upgraded database and roll forward;
restoring a pre-upgrade backup would discard intervening writes and is a separate recovery decision.

#### Private desktop annotation (version 1)

Submit `attachments` with zero or one annotation object and a normal nonempty message. The
legacy `annotation` object is an alternate input, not a second attachment. Both shapes use the
same receipt digest. In responses `attachments` is always an array; its screenshot has
`kind: "screenshot"` and the same replay metadata, private Library ID and authenticated image
paths as the legacy `annotation` projection. The message, Library record and attachment link
commit together. Never pre-upload to `/library/uploads` or supply an existing asset ID.
Freeze the complete draft and PNG for retry: on a lost response, reuse the same UUID,
bytes, metadata and original `If-Match`. On `revision_conflict`, refresh the thread/project
and retry the unchanged payload with the current ETag if still appropriate. A changed payload
with an already-used UUID is `409`. No failed upload may be retried as text-only implicitly.

The annotation object contains:

- `version: 1`; `css_width` and `css_height` are the captured scene canvas content-box size in
  CSS pixels (fractional values allowed). `raster_width` and `raster_height` are integer pixels
  of the original composite PNG. The canvas fills the saved raster edge to edge, without
  padding/cropping; the producer captures only scene pixels and marks, not DOM controls.
- `view_matrix` is world-to-view (`camera.matrixWorldInverse`), and `projection_matrix` is
  view-to-clip (`camera.projectionMatrix`, including any asymmetric offset). Both are the
  exact 16 finite values of the drawn frame, stored column-major, `M[row + 4*column]` and
  multiplied by column vectors: `clip = projection * view * [x,y,z,1]`, then divide by `w`.
  `ndc_depth` describes the recorded projection's NDC Z range: `minus_one_to_one` for
  ordinary WebGL, `zero_to_one` for ordinary WebGPU. These are normal near-to-far projections,
  not reverse-Z or stored depth maps. To place a projected world point in the drawing plane,
  set `u = (ndc.x+1)/2`, `v = (1-ndc.y)/2`.
- `strokes` is draw order and is `[]` for an unmarked screenshot. Each
  `{color, width_css_px, points}` is an opaque `#RRGGBB`
  polyline with round caps and joins (a single point is a round dot). Each `[u,v]` is
  normalized from the top-left, right/down. Edges are inclusive: CSS coordinates are
  `(u*css_width,v*css_height)` and continuous raster edge coordinates are
  `(u*raster_width,v*raster_height)` (pixel centers are half-integers). Draw CSS-width
  strokes in CSS space, then scale X and Y independently to the target raster; do not
  add a second DPR multiplier. Strokes are screen-space marks, not world-space geometry.
- Request only: `png_base64` is standard padded Base64 (no `data:image/png;base64,` prefix),
  up to 6 MiB decoded. Bounds: at most 9 MiB total JSON request, 8192 CSS px per axis,
  4096 raster px per axis and 12 million raster pixels total; 1–128 strokes, 1–2048 points
  per stroke and 8192 points total; `width_css_px` is greater than 0 and at most 64.
  The server validates a single decodable PNG frame and exact raster size.

In the response, `message.annotation` is null for text-only messages. Otherwise it returns
the replay fields (not `png_base64`) plus `library_asset_id`, `image_url` and `thumbnail_url`.
Both URLs are relative and return `image/png`, `Cache-Control: private, no-store` from
`GET /{pin_id}/thread/messages/{message_id}/annotation` (`?thumbnail=true` for a reduced image,
fit within 480×480). Direct consumers use an editor JWT or a self-issued local key as a
Bearer credential; the browser uses the normal
same-origin API proxy and session cookie, including when using the thumbnail URL as `img.src`.
No anonymous or non-local agent reads or signed storage URLs are available. Library list/get only include
these originals for a valid editor session and link to the same protected URLs. Annotation
images cannot be reused as public covers, scene objects, or job inputs. Keep private catalog
and thread cache entries scoped to the current editor session.

Archive/restore preserves the pin and message IDs and their annotations. Removing a pin or
resetting its project removes thread access, but its protected Library original remains until
project deletion. Ordinary Library mutations cannot remove or republish a managed screenshot.
Attaching through the message route requires an empty attachment slot. Explicit screenshot
removal or reply deletion revokes access to its original and thumbnail immediately; the existing
Library maintenance pass removes the bytes.
Project deletion revokes access immediately, and the storage maintenance pass removes the
original and thumbnail. Do not serve the predecessor version with private Library originals
still present: migration `20261216_0052` refuses downgrade while they exist.

`POST /comment-pins/convert` (under `/api/v1/projects/{project_id}`) accepts an editor or
an approved local agent.
It accepts a `client_conversion_id`, `marker_id`, and `destination` (`anchor` with a
positive `lift`, or `comment`). The conversion keeps the ID and stored base. While
raised, the thread is private and archived on the anchor, whose base cannot be moved, and its scene-object reference
is retained unless the instance is deleted. Collapsing restores the thread, or uses the
label as the first note for a standalone anchor. An anchor used by a trajectory cannot
collapse until those references are removed. A historical receipt never restores an old
marker. Migration 0049 refuses downgrade while archives or receipts exist; downgrading
would otherwise discard history or allow a replayed conversion to run again.

New and migrated pins default to `not_in_progress`. The thread response uses the same `pin.status`
as the scene pin list. The workflow route records explicit progress or completion; it does not
start work. Recording `done` appends the actual private solution (`is_solution: true`) in the same
transaction. A new ordinary follow-up reopens a solved thread as `not_in_progress`; an old-message
retry or first-note edit does not. Workflow clients send the reviewed thread's ETag in `If-Match`.
Do not retry completion against a fresh revision without reading the thread first. Downgrading 0047
removes workflow state and the solution marker, not message text.

Downgrading migration 0046 preserves the pins and their current first-note text, but drops replies
and submission receipts.

A desktop pin message does not trigger a model call or notification.
Outside comment-thread operations, access to the additional project-data operations still
requires an active local issuer key with the operator's `--allow-destructive` grant. Editor-issued
keys (even destructive ones), ungranted local keys and worker keys cannot use those operations.
Grant withdrawal removes that access without denying ordinary comment-thread operations.
Existing versioned project and Library client permissions, unversioned editor-only compatibility
routes, private Library discovery,
and editor-only account/key management do not change. Migration 0054 refuses downgrade
while active or archived local-agent attribution would be lost.

### Retired integration and existing data

Revision `20261220_0062` removes the retired Hermes comment transport and discards
its delivery records without replaying them. It does not change project
revisions, delete visible messages, or touch Library files. Historical projected
messages keep their IDs, author attribution, timestamps, and display positions;
ordinary pin edits still target the original note. Existing suspended pins and old
archives remain restorable. The removed environment settings are no longer read.

Project chat always uses the built-in OpenAI agent for new turns. Old chat receipts
remain read-only: a completed turn can still return its saved answer to an editor,
and an unresolved or cleared turn cannot run again under the same ID. The stored
chat generation distinguishes receipts from before and after a chat clear. The
optional comment display sequence records only historical overrides to posting order.

A schema downgrade to `20261219_0061` recreates empty transport tables, not queued
work or remote bindings. Keep the retired integration disabled if using older code.
Use a pre-upgrade backup if you need the removed transport metadata for archival
purposes; downgrading the schema cannot reconstruct it.

### Text comment scene views

Ordinary thread-message POSTs accept an optional version-1 `scene_view` with
column-major `view` and `projection` matrices, `ndc_depth`, and the CSS and actual
drawing-buffer dimensions from the last rendered frame. The matrices include any
active viewport offset. The metadata is stored on the individual message and
returned through the existing authenticated thread reads, not public pins. It does not create a
library asset or imply that scene geometry is archived. Text clients may omit it (including on
historical retries); annotation capture remains separate. CSS dimensions are bounded to 8192, raster
dimensions to 4096 per side and 12 million pixels. The editor omits metadata when
no usable frame is available rather than reading or resampling pixels.

### Local 3DGS library

The library stores file metadata in the database and PLY, SOG or original image files in
`~/.camera-path/library` by default. Set `CAMERA_PATH_LIBRARY_DIRECTORY` to choose another
directory. Keep this directory persistent across backend restarts. The local storage adapter
provides development upload and download routes. Storage access is behind `LibraryStorage`,
so API and library service code do not depend on
the storage implementation.

To upload a file, call `POST /api/v1/library/uploads` with its `name`, `size_bytes` and `format`
(`ply` by default; `sog`, `png`, `jpg`, `jpeg` and `webp` are also supported). PUT the bytes to the returned
`upload_url`, then call `POST /api/v1/library/{id}/complete`. The final step checks the uploaded
size and format signature before the asset appears in `GET /api/v1/library` with a
`download_url`. Scene objects reference library assets from individual projects.
Preparing, uploading, confirming and deleting assets require an editor JWT. Downloading
ready files is public.

Ready files expose nullable model-local `files[].bbox`; `LibraryAsset.bbox` remains legacy
metadata. Static GLBs use POSITION metadata from their default scene. Standard binary
Gaussian PLY and SOG use splat center bounds. Missing or unsupported geometry stays null.
Scene reads and edits use these stored file boxes, never the underlying model bytes.

Migration 0050 uses only attributable single-file legacy metadata. To try deriving a missing
box from an existing file, run the separate command from `backend/` with the intended migrated
database and Library storage settings:

```bash
uv run python -m camera_path.library_bounds_backfill ASSET_ID FILE_ID
```

It does not replace a known box. If the file's box becomes known, affected project bounds are
recomputed in the same commit, advancing the revision where the aggregate changed.

`DELETE /api/v1/library/{id}` removes the asset, its stored files and every scene object
that references it in every project. Remaining clouds retain their order with consecutive
positions, and each affected project's revision advances once. A storage deletion error
rolls back database changes so the request can be retried; missing file content is tolerated.
An unknown or already deleted asset returns 404.

`POST /api/v1/library/bulk-delete` accepts `{"asset_ids": ["id-1", "id-2"]}` and deletes
the entire selection in one request. All IDs are validated before files are touched. Each
affected project advances its revision once for the whole batch. `LibraryStorage.stage_delete`
keeps recoverable content until SQL commit; the local adapter moves files to a temporary
directory on the same filesystem and restores them on staging or transaction failures.
The frontend uses checkboxes and Actions → Delete selected with a React confirmation dialog.

### S3 library with a local backend (M3-1)

Install the AWS extra with `uv sync --extra aws`. Set these values in `backend/.env`, using the
`LibraryBucket` output from the [CDK stack](../infra/README.md) and its region.

```dotenv
CAMERA_PATH_AWS_LIBRARY_STORAGE=s3
CAMERA_PATH_AWS_S3_BUCKET=<LibraryBucket output>
CAMERA_PATH_AWS_S3_PREFIX=library/
CAMERA_PATH_AWS_REGION=us-east-1
```

The existing `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in `.env` are read as secrets and
passed to Boto3; temporary credentials may also set `AWS_SESSION_TOKEN`. Alternatively set
`CAMERA_PATH_AWS_PROFILE` to a configured local profile and omit explicit keys. With neither supplied,
Boto3 uses its standard credential chain, including an EC2 IAM role. Standard `AWS_REGION`, `AWS_DEFAULT_REGION` and `AWS_PROFILE` remain supported as fallbacks;
project-prefixed values take priority. No AWS credentials reach
the browser. Keep `.env` untracked.

Run `uv run --extra aws alembic upgrade head`, then
`uv run --extra aws uvicorn camera_path.api:app --reload --no-proxy-headers`. Start the frontend with its
server-side `CAMERA_PATH_BACKEND_URL=http://127.0.0.1:8000`. S3 mode does not mount the local
file-content routes. Set `CAMERA_PATH_AWS_LIBRARY_STORAGE=local` to use filesystem storage again.
Use a separate `CAMERA_PATH_DATABASE_URL` for the S3 trial: switching adapters does not migrate
existing local files, and the database stores keys, not the storage backend or temporary URLs.

The browser PUTs bytes directly to a SigV4 URL for `library/_uploads/<id>.<format>`. Completion
checks the actual size and file signature using HeadObject and a range read, then copies the
staged object with the inspected ETag to `library/<id>.<format>`. The staging object is removed.
An old upload URL cannot overwrite the confirmed file. Completion is idempotent. If SQL fails
after the copy, the next attempt can recover the promoted object. Download URLs use the permanent key
and an attachment filename, including for guest viewing and project-cloud instances.
`CAMERA_PATH_AWS_S3_URL_TTL_SECONDS` defaults to 300 (60–3600). Refresh library/project metadata to
obtain fresh URLs after expiration; temporary AWS credentials may expire sooner.

See the [infrastructure guide](../infra/README.md) for the bucket's CORS rules and IAM
permissions for local development.

Deletion copies objects into `library/_delete/<operation-id>/` before removing live keys.
Staging or SQL failures restore them; backups are removed after commit. If restoration fails,
backups are retained for recovery. Cleanup failure after commit is logged without reporting a
failed deletion. A process crash can leave staging/backup objects: retain `_delete/` for manual
recovery and remove abandoned `_uploads/` only after their signed URLs expire. Replaying an
unexpired upload URL may recreate an unreferenced staging object.

Local smoke check: sign in, upload a PLY or SOG, view it in a project, download as a guest, restart the
backend and reopen it, then delete as an editor (including bulk deletion). Verify that guest
upload/completion/deletion is rejected. See [Test](#test) for the full backend suite.

### User profile settings

`GET /api/v1/profile/settings` returns the shared guest viewer profile. `webgpu_tile_renderer`
defaults to false (Spark/WebGL), `show_grid` defaults to true and `gaussian_dpr` defaults to
`"1x"` and also accepts `"system"`.
Anonymous reads never create or update profile rows. `PATCH` requires an editor JWT and saves
only supplied fields; it publishes the confirmed values as the guest fallback. No project ETag
is required. `CAMERA_PATH_DEV_USER_ID` (default `dev-user`) retains the existing M2 profile key;
it does not identify the authenticated editor or scope projects/chat/library to an owner.
The host no longer uses this shared profile for personal preferences. Existing legacy clients can
still read and publish the shared viewer profile without accessing any personal settings.

The host starts with browser-local preferences. Signed-in editors reconcile against
`GET /api/v1/profile/editor-settings` and save only changed fields with `PATCH` on the same path.
Both are editor-session-only and require `X-Camera-Path-Settings-Session` from `/auth/session` to
reject requests if the browser switched credentials. The backend derives the account from the
authenticated principal. Unsaved fields are omitted, including for a new profile; the shared viewer
profile is not copied. The synced fields are renderer, grid, Gaussian DPR, and six-digit hex accent.
Guest changes, theme, chat visibility, and desktop comment reframing remain browser-local.

### Editor authentication

Reads of projects, resources, library files, chat history and jobs are public. Every ordinary
write route, including local library uploads, job creation and both agent endpoints, uses the common
`@authenticated` decorator below `@router.post/patch/put/delete(...)`. Anonymous or invalid JWT
writes return
401 before revision checks or side effects. `AuthenticatedRoute` adds the standard FastAPI dependency
when registering marked endpoints; the decorator leaves endpoint signatures unchanged. Data remains
shared between guest and editor.

Configure these routers with `APIRouter(route_class=AuthenticatedRoute)`. Decorators execute from
bottom to top: `@authenticated` marks the function first, then `@router...` registers the protected
endpoint. It does not wrap or call the route decorator.

Configure a random signing secret with at least 32 bytes in `backend/.env` (never commit it):

```bash
uv run python -c 'import secrets; print(secrets.token_urlsafe(48))'
```

Set the printed value as `CAMERA_PATH_JWT_SECRET`, then prepare the database and single account:

```bash
uv run alembic upgrade head
uv run editor-create you@example.com
```

The command creates an editor with a password entered twice (8–1024 characters)
and stores a salted Argon2 hash. Creating an editor requires an empty account slot.
Use the [password change and local recovery commands](#editor-password-change-and-local-recovery)
for an existing editor.
The new migration `20261006_0011` preserves project/library/profile data and adds editor sessions.
Missing/short signing secrets disable login and authenticated requests; public reads still work.

`POST /api/v1/auth/login` accepts JSON `{ "username": "you@example.com", "password": "..." }`
and returns a challenge with a delivery channel. `/api/v1/auth/verify` consumes the code and returns
`access_token`, `token_type` and `expires_in` to direct API clients. In explicit development
off mode, login returns the token directly. Use `Authorization: Bearer ...`
for writes and `GET /api/v1/auth/session`. JWT validation fixes HS256 and checks signature, issuer,
audience, required claims, expiry and the active server session. Default lifetime is eight hours;
`CAMERA_PATH_JWT_TTL_SECONDS` accepts 60–86400 seconds. No refresh token is issued.
`POST /api/v1/auth/logout` revokes only the current session, so replaying that JWT fails immediately.
Sign-in and code delivery/check limits are persisted across backend processes and restarts
(see the email second factor section below). A request already authenticated/in flight may finish after logout.

The Next.js proxy stores the JWT in an HttpOnly, SameSite=Strict cookie (Secure in production),
adds Bearer authorization for the backend, and validates the Origin of every browser write.
The browser receives session metadata rather than the raw token. Cookies and JWTs are not in
localStorage. The same proxy works locally and on Vercel; only its server-side backend URL changes.

### Scene objects

`scene_objects` stores project-owned library instances or client-rendered primitives. Each object has
`parent_id`, local `position: [x,y,z]`, normalized `quaternion: [x,y,z,w]`, positive
`scale: [x,y,z]`, `library_asset_id`, `library_asset_file_id`, `sort_order` and `visible`.
The client composes world matrices and inherited visibility from the hierarchy.

A primitive has a nullable TEXT `primitive` containing a validated JSON string, for example
`{"type":"sphere","color":"#60a5fa"}`. Supported types are `cube`, `sphere` and `cone`;
unknown fields and invalid RGB hex colors are rejected. Exactly one source is required:
`primitive`, or a library asset/file reference. Primitive instances have null library IDs,
format and download URL. No geometry or generated model file is stored on the server.
The client builds centered unit geometry (cube sides 1, sphere diameter 1, cone diameter/height 1
with its tip along +Y). Existing local TRS defines its placement and dimensions; omitted primitive
transforms are identity. The agent's `create_scene_primitive` tool uses this same path.

Use `GET/POST /api/v1/projects/{id}/scene-objects` and
`PATCH/DELETE /api/v1/projects/{id}/scene-objects/{object_id}`. Creation defaults to the
asset's primary file and converts omitted transforms from its library defaults;
an explicit position is already the canonical local position, with no extra offset.
PATCH can change local transforms, parent, visibility and global project sort order.
Omitting parent preserves it; `parent_id: null` detaches with the local transform retained.
Parents must belong to the same project and cannot create cycles. Delete a parent's
children or detach them before deleting it; otherwise deletion returns `409`.
The same restriction protects surviving children during single/bulk asset deletion.
Mutations use the project revision in `If-Match`. Reset/delete clears the whole graph.

`GET /api/v1/projects/{id}` returns the stored world-space `bbox` with the project revision, without
opening model files. It encloses the transformed local boxes of all model instances (including
hidden instances), not paths, anchors or pins. Scene geometry changes and project-wide resets
update the box in their write transaction. An empty project, or a project with even one model
without usable local bounds, gets `bbox: null`.

Cube, sphere and cone have local bounds of `[-0.5, 0.5]` on each axis. Library instances use the
asset's optional `bbox`, shared by its file representations. Trellis produces PLY point-position
bounds; its corresponding SOG representation shares those bounds when the result manifest provides
them. Ordinary PLY, SOG and GLB uploads do not write bounds (GLB validation does not extract them),
and legacy imports and worker manifests can also lack bounds. The backfill does not read or infer
bounds from asset files.

Migration `20261213_0045` backfills from SQLite metadata without changing scene revisions. Back up
the database and pause writers before upgrading: older binaries can ignore the new column but do not
maintain it, so do not mix writer versions. When rolling back to an old writer, downgrade first (it
drops only the derived column), then re-run the upgrade/backfill before returning to the new writer.

Run `uv run alembic upgrade head` before starting against an existing database.
Migration `20261104_0016` preserves object IDs/order/visibility and rendered transforms,
converts Euler XYZ to quaternions, expands uniform scales and folds model offsets
into position. Existing objects become roots and reference their actual primary file.
The `/clouds` interface is replaced by `/scene-objects`; deploy backend and client together.
A populated graph requires a pre-migration backup for a lossless downgrade.

Open <http://127.0.0.1:8000/docs> for the Scalar API reference. The generated OpenAPI document is
served at <http://127.0.0.1:8000/api/v1/openapi.json>. The backend loads configuration from
`backend/.env`. Geometry and REST endpoints work without an API key. Set `OPENAI_API_KEY` in that
file only for the chat endpoints.

The canonical API is mounted at `/api/v1` and returns project metadata or one resource, never a
full `Project` snapshot. Existing unversioned URLs remain temporarily available for the frontend
as aggregate legacy endpoints and are hidden from OpenAPI. Read responses for one project include
an `ETag` containing its revision, for example `"4"`. Send that value in `If-Match` when mutating
the canonical API; a stale value returns `409`, and an omitted value returns `428`. Legacy aliases
do not require `If-Match`.

FastAPI routes and Pydantic models define the HTTP contract and generate OpenAPI.
Regenerate the checked-in schema artifact after changing the API contract:

```bash
cd backend
uv run openapi-export openapi.json
```

### Frontend invalidation contract

Every project resource carries the same project revision ETag. When parallel reads return
different revisions, refetch only responses whose ETag is older than the highest observed value.
After a successful mutation, invalidate these resources:

| Mutation | Resources to refetch |
| --- | --- |
| Project metadata | project metadata |
| Anchors | anchors, compiled trajectory |
| Scene points | scene points, compiled trajectory |
| Trajectory segments | editable trajectory, compiled trajectory |
| Speed timeline | speed timeline, compiled trajectory |
| Aim timeline | aim timeline, compiled trajectory |
| Orientation timeline | orientation timeline, compiled trajectory |
| Depth-of-field timeline | depth-of-field timeline, compiled trajectory |
| LiDAR settings | LiDAR settings |
| Scene objects | scene objects, project metadata |
| Chat message/history | chat messages |
| Agent command or project reset | all project resources |

## Test

Run the suite in a shell without exported `AWS_*` or `CAMERA_PATH_*` settings. Tests
that load their own `.env` files depend on those values taking effect.

```bash
cd backend
uv sync --frozen --extra aws
.venv/bin/python -m pytest
.venv/bin/ruff check .
```

## Populate development data

Create four demo projects for frontend development. The set includes a random spline, a random
spiral, a mixed spline → spiral → spline path and a sparse inertial path. Rerunning the command
with the same seed reuses the existing projects.

```bash
cd backend
uv run db-populate
```

Use another seed to create another set of demo projects.

```bash
uv run db-populate --seed 17
```

## Trajectory controls

Both control graphs use `path_position` in normalized arc length: `0` is the beginning of the
compiled trajectory and `1` is its end. This keeps keyframes stable if the path is resampled.
The compiled arc-length table adaptively samples every cubic Bézier according to
`CAMERA_PATH_COMPILE_TOLERANCE`, allowing the client to map distance to each curve's parameter.

Spline and spiral primitives remain separate authoring objects. Connected spline runs use a
global C² minimum-jerk quintic planner, then adaptive cubic Bézier approximation controlled by
`CAMERA_PATH_COMPILE_TOLERANCE`. At a shared boundary with a spiral, the spline planner uses
the spiral's analytic tangent direction. Analytic spirals are not deformed at these junctions.
Bézier lengths and the adaptive arc-length table are computed from the resulting curves.

The motion profile has a positive `default_speed` in metres per second. With no keys the camera
moves at that constant speed. A speed key stores a speed and one transition to the following key:

- `smoothstep` makes a smooth S-shaped transition;
- `linear` changes speed linearly;
- `hold` keeps the current speed, then jumps at the following key.

The compiler integrates reciprocal speed over the path and returns `duration_seconds`; it does not
mistake average speed for average travel time.

A camera key contains either `follow_path` (forward or backward tangent) or `look_at_point`, which
references an independently editable world-space scene point. The compiled payload resolves scene
point ids to positions. At runtime, the client computes each endpoint view direction, interpolates
them with the key transition weight, normalizes the result, and constructs orientation using
`world_up`. This allows a smooth blend from following the trajectory to looking at an object.

The aim track chooses that base view direction. The separate orientation track applies local
offsets on top of its frame in this fixed order: `yaw_deg` around local up, `pitch_deg` around local
right, then `roll_deg` around the view axis. API and storage values are degrees and remain
unwrapped: interpolating yaw from `0` to `360` means one full turn. `linear` and `smoothstep`
interpolate each of the three scalar angles; `hold` keeps the left key's angles until the next key.
The backend validates and sorts these semantic controls; the frontend/runtime constructs the final
quaternion.

## REST workflow

1. Create a project with `POST /api/v1/projects` and restore project metadata with
   `GET /api/v1/projects`.
2. Load anchors, scene points, editable trajectory, each timeline, and chat messages with separate
   requests. All project resource responses carry the same project-level `ETag`.
3. Add lifted path anchors with `POST /api/v1/projects/{id}/anchors`.
4. Add spline or spiral segments, or delete one under `/api/v1/projects/{id}/segments`.
5. Manage look targets under `/api/v1/projects/{id}/scene-points`.
6. Manage speed, aim, orientation, and depth-of-field through their separate timeline resources.
7. Set baseline yaw, pitch and roll with
   `PATCH /api/v1/projects/{id}/camera/orientation`:

   ```json
   {
     "yaw_deg": 360,
     "pitch_deg": -10,
     "roll_deg": 5
   }
   ```

8. Fetch `/api/v1/projects/{id}/trajectory/compiled` for derived playback geometry.
9. Rename or delete the project through `/api/v1/projects/{id}`.
10. Clear chat with `DELETE /api/v1/projects/{id}/chat`.
11. Clear trajectory and timeline resources with
    `DELETE /api/v1/projects/{id}/trajectory`.
12. Reset all resources while preserving project identity with
    `POST /api/v1/projects/{id}/reset`.

Deleting a referenced scene point returns `409` unless `?cascade=true` is supplied; cascade also
deletes its camera keys. Mutations advance one shared project revision.

## Scene context and image attachments in chat

Chat message bodies accept optional `selected_object_id` and `attachment_ids` (up to eight).
The editor uses explicit `@label` / `@instance name` references in message text and does not send
the current selection as hidden context. The agent resolves names against the project's anchors
and scene instances. API clients may still supply a selection snapshot explicitly.
The backend saves a project-validated selection snapshot with the user message; changing selection
later does not retarget an earlier request. Original PNG/JPEG/WebP images (up to 20 MB each) are
staged with `POST /api/v1/projects/{id}/chat/attachments`, uploaded to the returned URL, then validated
with `POST /api/v1/projects/{id}/chat/attachments/{attachment_id}/complete`. Staging does not publish
the image in the library. The agent can publish an uploaded original when it needs to use
the image in a generation pass. JPEG exports with auxiliary images keep the original file
in chat and Library. The agent and generation passes use the main image.

## Pass jobs in project chat

The project agent queues generation by submitting a job with `definition.passes`. One job can
generate an image, generate a 3DGS model from it and replace a target anchor. A pass can reference
an earlier result with `{"$ref":"image.image"}` or `{"$ref":"model.model"}`. The worker publishes
generated assets in the Library before reporting the pass outputs. Each generation pass can set
`asset_name` to choose the Library name.

The chat message stores a link to the job. The same job appears in Jobs and in the project
conversation. The worker continues processing if the user leaves the project or clears its chat.
If the user asks to confirm the plan, the agent saves the job as a draft and starts it after
approval in the chat. Routine scene and trajectory edits use the agent's existing tools.

External agents create and start the same global jobs using `POST /api/v1/jobs` and
`POST /api/v1/jobs/{job_id}/start` with an agent key. See the [job execution skill][job-skill]
for the definition and references.

[job-skill]: https://api.camerapath.dev/skills/camera-path-job-execution/v1/SKILL.md

## Streaming chat

`POST /api/v1/projects/{id}/chat/messages/stream` accepts the same JSON body as the regular chat endpoint
and returns `text/event-stream`. It is intended to be consumed with streaming `fetch()` because
native `EventSource` cannot send a POST body.

- `delta` events contain `{ "text": "..." }` as model tokens arrive;
- the final `result` event contains the answer and compiled trajectory; clients refetch invalidated
  resources through the shared project revision;
- an `error` event reports failures that happen after streaming response headers were sent.

The non-streaming `/api/v1/projects/{id}/chat/messages` returns the same resource-oriented result.
All chat endpoints are under `/api/v1`.

## Private MCP

Run the MCP process alongside the API with the same `CAMERA_PATH_DATABASE_URL`. Apply migrations
before starting. The MCP process serves Streamable HTTP at `/mcp` over a Unix socket in a directory
owned by the service account and accessible only to that account and its group.

```bash
cd backend
uv run alembic upgrade head
uv run camera-path-mcp serve --socket /run/camera-path-mcp/mcp.sock
```

Issue a separate key for each authorized external MCP client.
The command returns the bearer token and its revocation ID once. Store each token in its client's
secret store. Keys have read access by default. Pass `--write` to permit changing baseline speed.

```bash
uv run camera-path-mcp issue --project-id PROJECT_ID --name external-editor --write
uv run camera-path-mcp issue --project-id PROJECT_ID --name external-reader
uv run camera-path-mcp revoke KEY_ID
```

Connect the client through an SSH tunnel or a private proxy. For example, this tunnel binds on the
client's loopback interface. Configure the client's Streamable HTTP URL as
`http://localhost:8765/mcp` and send `Authorization: Bearer TOKEN`. A private HTTP proxy can
forward to the Unix socket with a `Host: localhost` header.

```bash
ssh -N -L 127.0.0.1:8765:/run/camera-path-mcp/mcp.sock OPERATOR@PRIVATE_HOST
```

`get_project_state` takes the assigned `project_id` and returns a scene snapshot with its
`revision`. With a write-enabled key, call `set_default_speed` with the same `project_id`,
the returned revision as `expected_revision`, and the new `speed` in metres per second.
The result includes the new revision. To restore the previous speed, read the current revision
and submit the previous value. A `revision_conflict` requires a fresh read before another edit.

The object tools are separately opt-in. Existing keys retain exactly their previous permissions;
`--write` does not grant object editing, and `--scene-write` does not grant baseline-speed writes.
Issue keys locally and revoke them independently. Both write tools recheck the exact key's
project and write grant inside the same database transaction as the revision and data change.
Revocation committed before writer admission rejects the queued write without changing the
project revision; a write already holding the writer lock finishes before revocation commits.

```bash
uv run camera-path-mcp issue --project-id PROJECT_ID --name object-reader --scene-read
uv run camera-path-mcp issue --project-id PROJECT_ID --name object-editor --scene-write
```

| Tool | Grant | Existing domain operation |
| --- | --- | --- |
| `get_project_state` | Valid project key | Existing project snapshot |
| `set_default_speed` | `--write` | Existing revision-checked trajectory draft save |
| `find_scene_objects` | `--scene-read` or `--scene-write` | Read a bounded project scene-object page |
| `update_scene_object` | `--scene-write` | Same validated atomic object update as REST PATCH |

Example lookup: `{"project_id":"PROJECT_ID","name":"Cube","limit":20}`. Literal substring
matching is case-insensitive for ASCII under SQLite. Results contain object IDs, names, types,
parent IDs and a project revision. Multiple matches are returned rather than guessed. Pass
`next_cursor` as `cursor` on the next call with the same project, name and limit. The cursor is
revision-bound; restart lookup if a concurrent edit invalidates it.

Example edit: `{"project_id":"PROJECT_ID","id":"OBJECT_ID","expected_revision":12,"changes":{"visible":false}}`.
The supported changes are name, parent, order, visibility, position, quaternion, scale, local
matrix and existing light parameters. Read the resulting revision and changed fields from the
response. An edit requires the same project revision, and invalid objects or parents do not
advance that revision. Set `parent_id` to null to detach to the root.

This is the initial scene-only increment for #563. Creation, grouping, destructive scene actions,
Library grants/uploads, Jobs grants/lifecycle, labels, measurements and additional timeline
operations are not exposed yet. Profile, authentication, key administration, arbitrary REST
forwarding, chat and worker operations are not part of the MCP allowlist. No public endpoint
is added. Before downgrading the scene-grant migration, revoke expanded keys.

## Email second factor (M3-10)

The editor signs in with an email address and password, then confirms a six-digit
code. `/api/v1/auth/login` returns a challenge, **not a token**. Only
`/api/v1/auth/verify` issues a session; `/api/v1/auth/resend` replaces its code.
Codes expire after five minutes, allow five failed checks, and can be resent after
60 seconds. Resends keep the failed-attempt count. Challenges and rate budgets are
persisted in SQLite and survive restarts; successful consumption and session
creation use one serialized database transaction across processes. This repository
implementation currently targets SQLite (including its UPSERT and write lock).

Login permits 10 password attempts per minute per source and submitted email,
with an aggregate cap of 60 per minute per source. Code checks have a per-source
limit and a separate attempt counter on each challenge. The editor's delivery
budget applies only to eligible deliveries, with separate windows for sign-in
and password changes. New passwords require at least eight characters.
Source budgets use the peer resolved by Uvicorn. The AWS template overwrites
the forwarded address in Nginx and trusts only that loopback proxy. It also
rate-limits public authentication routes at the edge. A deployment with a
separate Next.js proxy should enforce per-client limits at its own public
ingress, which has access to the browser's connection address.
Delivery failures do not issue a token or enable a challenge. Codes, passwords and
JWTs are never logged. Delivery uses a stored editor address, not a request-supplied
recipient. Email addresses are trimmed/lowercased and checked with a simple regex;
this is not a full RFC validator or a claim of inbox ownership before confirmation.

### Local verification before any CDK deployment

Use Mailpit as a local inbox. This exercises the full email-code flow locally.
From the repository root, start the inbox with Compose.

```bash
docker compose -f backend/compose.yaml up -d --wait mailpit
```

In a separate terminal, from `backend/`, add these settings to `.env` (keep your
existing JWT secret, or generate a new random secret of at least 32 bytes):

```dotenv
CAMERA_PATH_ENVIRONMENT=development
CAMERA_PATH_AUTH_SECOND_FACTOR=email
CAMERA_PATH_AUTH_EMAIL_DELIVERY=smtp
CAMERA_PATH_AUTH_SMTP_HOST=127.0.0.1
CAMERA_PATH_AUTH_SMTP_PORT=1025
CAMERA_PATH_AUTH_EMAIL_FROM=noreply@camerapath.dev
CAMERA_PATH_AWS_LIBRARY_STORAGE=local
CAMERA_PATH_DATABASE_URL=sqlite+aiosqlite:///./camera_path_2fa.sqlite3
CAMERA_PATH_JWT_SECRET=<your-random-secret-at-least-32-bytes>
```

Use a fresh trial database to keep your normal local projects separate. To use an
existing database instead, back it up and keep its configured URL. The new migration
revokes existing editor sessions, but preserves the editor record and project data.
For a fresh trial, create the editor with an email address:

```bash
uv sync --frozen
uv run alembic upgrade head
uv run editor-create you@example.com
uv run uvicorn camera_path.api:app --host 127.0.0.1 --port 8000 --no-proxy-headers
```

The CLI asks for a password of at least eight characters. To retire a legacy
non-email login, use the explicit account deletion command with its exact old
username, then create the editor with its email address.

Run the frontend with `CAMERA_PATH_BACKEND_URL=http://127.0.0.1:8000` and `npm run dev`.
Open its Profile dialog, enter email/password, then read the code at
`http://127.0.0.1:8025`. Before confirming, editing must remain unavailable. Verify a
wrong code, a correct code, sign out, and inability to reuse the previous code.
For a new challenge, test resend after 60 seconds (the previous code stops working),
and expiry after five minutes. Mailpit is a development inbox; it does not demonstrate
AWS IAM, DNS verification, production delivery or inbox spam placement.

For ordinary development without a code, explicitly set
`CAMERA_PATH_AUTH_SECOND_FACTOR=off` with `CAMERA_PATH_ENVIRONMENT=development`.
Use this only with the loopback-bound local launcher (`./scripts/dev.sh start`);
do not expose or proxy that instance publicly. The launcher skips Mailpit in this
mode. Email/password remain required; SMTP and SES are not called. Off-mode tokens are
rejected when the backend requires a second factor. Production accepts email through
SES, a configured Telegram bot, or Authentik. Switching storage or browser hostnames is
independent of the selected sign-in channel except that Authentik uses an exact callback.

For Authentik, set `CAMERA_PATH_AUTH_SECOND_FACTOR=authentik` and the
`CAMERA_PATH_AUTH_AUTHENTIK_` settings `ISSUER`, `CLIENT_ID`, `CLIENT_SECRET`,
`REDIRECT_URI`, `SUBJECT`, and `EDITOR`. Use a confidential application-specific client
restricted to Authorization Code with S256 PKCE, a signed ID token, and a policy binding
only the approved IdP account. `SUBJECT` is its immutable OIDC subject; `EDITOR` is the
existing local editor email, not a value accepted from Authentik claims. `REDIRECT_URI`
must be the HTTPS frontend origin plus `/api/v1/auth/authentik/callback`. Terminate
that callback in the frontend BFF; don't expose its upstream token response via public
ingress. Run a single API worker in this mode: short-lived pending sign-ins are held in
memory and restarting invalidates them. Use a private secret mount for `CLIENT_SECRET`.
Never log the callback query or token responses. Legacy password and OTP endpoints do
not authenticate in this mode, even when Authentik is unavailable. App logout revokes
the Camera Path session, not the shared Authentik SSO session. Keep worker/API keys
separate and pointed at the existing API; set the CLI web URL to the Authentik-enabled
frontend origin for browser-based approval.

### Optional real SES test from a local backend

If a verified SES sender already exists, no app-stack deployment is needed to test
real delivery: install `uv sync --frozen --extra aws`, select
`CAMERA_PATH_AUTH_EMAIL_DELIVERY=ses`, set `CAMERA_PATH_AUTH_EMAIL_FROM` to that
verified sender, and set `CAMERA_PATH_AWS_REGION` plus your existing AWS profile/SSO
credentials. Its IAM role must allow `ses:SendEmail` for the sender identity.
In sandbox, verify the editor's recipient email in that **same region** first.
If no identity is verified yet, local SMTP checks can proceed immediately; real
SES requires creating/verifying the identity and DNS separately or with CDK.
See `infra/README.md` for the post-review deployment and delivery checks.

### Telegram second factor on a VPS

Use a dedicated bot for each deployment and allow outbound HTTPS to
`api.telegram.org`. Set these values in the backend's private environment file.

```dotenv
CAMERA_PATH_AUTH_TELEGRAM_BOT_USERNAME=YourCameraPathBot
CAMERA_PATH_AUTH_TELEGRAM_BOT_TOKEN=<token-from-BotFather>
```

Choose the incoming update transport with `CAMERA_PATH_AUTH_TELEGRAM_TRANSPORT`.

- **Polling**. Set `CAMERA_PATH_AUTH_TELEGRAM_TRANSPORT=polling` for the API, the
  worker, and the enrollment CLI. Run `uv run telegram-auth poll` as a separate
  supervised process from `backend/`. It uses outbound HTTPS and does not need a
  webhook URL or webhook secret.
- **Webhook**. This remains the default. Generate
  `CAMERA_PATH_AUTH_TELEGRAM_WEBHOOK_SECRET` with `secrets.token_urlsafe(32)`,
  make the backend's webhook path reachable over public HTTPS, and register it
  with `uv run telegram-auth register-webhook https://api.example.com/api/v1/auth/telegram/webhook`.

#### Initial setup and verification

1. Back up any existing SQLite database and run `uv run alembic upgrade head`.
   For S3 storage, install with `uv sync --frozen --extra aws` and use credentials
   scoped to the library bucket and prefix.
2. For a fresh VPS, set `CAMERA_PATH_ENVIRONMENT=production` and
   `CAMERA_PATH_AUTH_SECOND_FACTOR=telegram`. Set `CAMERA_PATH_CLI_WEB_URL` to
   the public HTTPS frontend URL. Start the API and the selected update
   transport. In polling mode, wait for `Telegram poller started.`
3. Run the following from a trusted terminal with the API's settings and
   database. Supply the owner's email and numeric Telegram user ID.

   ```sh
   uv run editor-create --generate-temporary-password --telegram-user-id 123456789 you@example.com
   ```

   The command prints a temporary password, the sign-in URL and the bot link.
   Give the owner the links and deliver the password privately.
4. The owner opens the bot and presses **Start**, then signs in with the editor
   email and temporary password. The six-digit sign-in code confirms the
   Telegram identity and opens the editor. The owner can choose a new password
   afterward under **Change password**.
5. Before opening the deployment to users, verify sign-in, password change and
   uploading and reading a test Library asset.

The temporary password lasts 24 hours. An administrator can replace an expired
password with the explicit `--recover` flag, which keeps any previously
selected or verified Telegram recipient. Supply the owner's numeric Telegram
user ID when creating a temporary Telegram account or recovering one without
a selected recipient.

For an existing email deployment, keep the current factor while starting the new
transport. Sign in, choose **Link Telegram**, confirm the password and email code,
and complete linking in the same browser session. Switch the factor to Telegram
and restart the API and poller after the profile shows the verified link. The editor
email remains the login identifier. Use **Replace Telegram** while you still
control the current chat. Run trusted-host `telegram-auth enroll` if the current
chat is unavailable. That recovery revokes editor sessions, CLI credentials,
API keys and pending sign-ins.

#### Switching transports and operating the poller

Run one dedicated poller for the deployment, with the same environment and
persistent SQLite directory as the API. The API workers never start their own
pollers. Processes and containers sharing that directory also share the bot's
file lock. Telegram rejects competing long polls for the same bot across
deployments. The worker stops on conflicts or bad credentials. For systemd,
use `RestartPreventExitStatus=78` to keep configuration errors from restarting
the worker continuously.

To switch from webhook to polling, stop the old webhook receiver for this bot.
Set polling mode and run `uv run telegram-auth delete-webhook` once to remove
the registered webhook and retain Telegram's pending queue. Without that
explicit command, a registered webhook prevents polling from starting. To move
back, stop the poller, set webhook mode and its secret, then start the receiver
and run `register-webhook`. Registration also retains pending updates.

The poller processes updates in ID order and acknowledges a batch on the next
request. It starts from Telegram's unconfirmed queue after a restart. Already
processed enrollment links are deduplicated in SQLite. It retries rate-limited
sends and failures to connect, respecting Telegram's retry delay. If a send may
have reached Telegram before an error or crash, the reservation prevents
duplicate delivery. Request a new enrollment link after an unconfirmed send.

### Editor password change and local recovery

MFA is part of sign-in. Once signed in, open **Change password** or visit
`/change-password`. Enter the current and new passwords. The change completes
in that request and keeps this browser signed in with a replacement session.
Other editor sessions, CLI credentials, API keys and pending challenges are
revoked. The verified Telegram identity is retained.

For a lost or expired password, run this from a trusted backend terminal using
the same settings and database as the API:

```sh
uv run editor-create --generate-temporary-password --recover you@example.com
```

The command prints the temporary password once with the sign-in URL. Deliver it
to the owner privately. The owner signs in with that password and the configured
second factor, then can choose to change it. Recovery revokes prior sessions and
keys immediately and preserves any verified identity.

For explicit account removal, run `uv run editor-delete you@example.com` and type
the email to confirm. Pass `--yes` for deliberate non-interactive confirmation.
The command removes credentials, pending authentications and identity links in
one transaction. Projects, trajectories and Library assets remain available for
public reads. The CLI requires temporary-password mode to recreate the account. Run
`editor-create --generate-temporary-password`
with the email and, for Telegram onboarding, the pending recipient as shown above.
Recreating the same email requires the new temporary password and fresh MFA.
If creation fails, the instance stays read-only until an administrator completes
setup. Account creation and removal are local CLI operations.

## Application composition

`api.create_app` builds the common application from `AppDependencies`. Its
`@with_infrastructure` decorator in `composition.py` selects and injects local/AWS storage,
and the email or Telegram second factor, then adds filesystem byte-serving routes if needed.
Storage overrides control the available content routes.
The core factory and auth service do not select or import dev/AWS providers. The application
lifespan manages the repository and background inference tasks.

## Autonomous API integration tests

The standalone [HTTP contract suite](../integration/README.md) starts a disposable backend,
SQLite database, SMTP inbox and OpenAI-compatible HTTP fixture. It exercises the real
email-code login flow without an external email account or provider credentials.
See that guide for setup, API coverage, the optional real-time expiry test and CI.

## API keys

Open **Profile & settings → API keys** as an editor. An **Agent** key grants
read and write access to the client API for projects, scene objects and points,
anchors, trajectories, timelines, chat, library assets, jobs and viewer settings.
An editor can explicitly authorize deletions and project resets at issuance.
Locally bootstrapped keys use the standard agent permission set. Use
`Authorization: Bearer <api-key>` against the backend API origin or install
the [agent CLI](../cli/README.md). Account and key management require an
editor session. A **Worker** key grants inference registration, the notification
WebSocket and claim-scoped execution with the existing lease ownership checks.

API keys expire after 30 days. The profile lists expiry and provides revocation.
The key value is returned at issuance, and the backend stores a digest tied
to the current editor credentials. The migration gives existing keys 30 days
from the upgrade and applies the standard agent permission set. Older releases
cannot enforce these controls, so downgrading the migration revokes API keys.
See [worker setup](../job_worker/README.md#worker-api-key) for the CLI environment
variable.

## Declarative pass jobs

Create a draft with `POST /api/v1/jobs` and a `definition` containing `schema_version: 1`
and an ordered `passes` list containing `generate_image`, `edit_image`, `generate_3dgs`,
or `replace_anchor_with_asset`.
Replace the plan with `PUT /api/v1/jobs/{id}/definition` while
it is a draft. `POST /api/v1/jobs/{id}/start` locks the definition and queues the job.
The Jobs operations in `/api/v1/openapi.json` include an example and describe the permitted
inputs and named outputs. Read the execution skill at
`/skills/camera-path-job-execution/v1/SKILL.md` on the API origin.

In dev, use an editor session or agent key to post `start` followed by `complete` or `fail`
under `/api/v1/jobs/{id}/passes/{pass_id}`. Publish fixture files through the Library API first.
Pass completion records their IDs under `execution.asset_bindings` in the same transaction as the
pass status. Read the job back to verify its locked definition, statuses, and outputs. A stop request
allows an active pass to finish. Starting a stopped job continues with its first unfinished pass.

Upload existing images through the Library API and use the resulting `asset_id` as a job input.
Set the optional `asset_name` on a `generate_image`, `edit_image`, or `generate_3dgs`
pass to name its published Library asset. The pass `id` is used in `$ref` references.
To place generated models within a job, append a `replace_anchor_with_asset` pass per target
anchor. Set `project_id` and `anchor_id` and reference the corresponding model with
`"asset": {"$ref": "chair_model.model"}`. Each replacement records its `scene_object` output.
For a direct editor operation on a ready 3DGS asset, call
`POST /api/v1/projects/{project_id}/anchors/{anchor_id}/replace-with-asset`
with the project `If-Match` ETag and `{"library_asset_id":"…"}`. It returns the created
`scene_object_id`, the `removed_anchor_id`, and the new project ETag.

Migration `20261206_0031` removes `publish_image` from saved definitions, keeps recorded
outputs, and resolves references to already published images. Active jobs with unfinished
retired passes become stopped. If an unfinished job still needs a source image that was never
published, upload it through Library and supply its asset ID in a new draft.

Migration `20261205_0029` clears job history from before this release. It detaches library items,
preserves their files and scene references, and marks active chat steps waiting on removed jobs
as failed. Run it against your dev SQLite database with `uv run alembic upgrade head` from `backend`.
Migration `20261206_0033` links surviving jobs from earlier project chat pipelines to
their original messages. Saved assets, projects, and chat messages remain available.
The Jobs screens list and display jobs created through project chat or the API.

### Pass jobs on an inference worker

Use the CLI device login token as the bearer credential. Register before connecting to
`/api/v1/inference/commands` with `PUT /api/v1/inference/worker` and this body:

```json
{"schema_version": 1, "capabilities": [], "pass_jobs": true}
```

`pass_jobs` opts in to the full pass catalog. The WebSocket sends availability notifications such
as `{"schema_version":1,"type":"job.available","job_id":"…"}`. It can repeat an offer until a worker
claims it. When the backend restarts, register again and reconnect to receive queued work.

1. Send `POST /api/v1/inference/jobs/{job_id}/claim` with `{"claim_id":"<client-generated UUID>"}`.
   Keep that ID for retries. A successful pass-job claim returns `type: "pass_job"`, `attempt_id`,
   and `lease_expires_at`. Renew the claim with `POST /api/v1/inference/jobs/{job_id}/heartbeat`
   and the `attempt_id`. Read the plan and current progress at `GET /api/v1/jobs/{job_id}`.
2. Under `/api/v1/inference/jobs/{job_id}/passes/{pass_id}`, `POST /start` with the `attempt_id`.
   Work through the saved definition in order and skip successful passes on resume.
3. For a library output, `POST /uploads` with the attempt ID and file metadata. PUT the bytes at
   the URLs returned. Local PUTs use the worker bearer token. S3 URLs are presigned. Then
   `POST /publish` with the attempt ID, asset name, `primary_upload_id`, `upload_ids`, and model
   `bbox` when available. `POST /complete` with the attempt ID and `outputs` containing the
   published asset ID under the pass's output name. Each pass publishes one library asset.
   A model asset can have multiple PLY and SOG files.
4. For an anchor replacement, read the project ETag and `POST /replace-anchor` with the
   attempt ID and the `If-Match` header. The backend applies the declared replacement and
   records its scene output in one transaction. If any pass fails, `POST /fail` with the
   attempt ID and a structured error.

The lease covers the entire job. One worker can hold it at a time. If the lease expires, the
server keeps completed passes and returns the interrupted pass to `pending`. A stop request
keeps the job stopped once the active pass finishes or its lease expires. The backend uses the
same worker API with filesystem storage in dev and S3 on AWS.

## Library results and historical jobs

Library items can contain multiple SOG/PLY representations with one primary file.
The Jobs page includes historical jobs and their surviving results. Read them through
`GET /api/v1/jobs` and `GET /api/v1/jobs/{id}`. New results can be uploaded directly
to the Library or published by a pass job.

The command for generation is announced by the backend over a WebSocket to a paired
`camera-path worker`. The queue and its attempts live in SQLite, not on the device.
A worker gets source bytes over its scoped REST endpoints, renews a five-minute
lease, and uploads attempt-scoped artifacts. Dev uses filesystem staging; production
uses short-lived S3 PUT URLs with signed size/SHA-256. The server validates and
publishes the artifacts; the worker never writes final library keys.

Jobs have `draft`, `queued`, `running`, `succeeded`, `failed` or `cancelled`
status. The editor distinguishes waiting for a suitable worker from ordinary
queueing. Publication commits with the terminal result; repeating an acknowledged
completion does not create another asset. After three expired attempts the job
fails explicitly. Deleting assets does not change job history.

Use [Dev Setup and the device login/worker commands](../README.md#local-development).
Apply `alembic upgrade head` before running against an existing database. The
standalone backend command is `camera-path-server` (or `python -m camera_path.main`);
`camera-path` belongs to the worker CLI.

At startup, the backend makes older queued jobs that were never dispatched available to the CLI.
For older active jobs whose dispatch outcome is unknown, it records a failure. Published assets
and terminal job history remain available.

Dev Setup writes an active `CAMERA_PATH_GENERATION_DEFAULT_ROTATION_DEG=[180,0,0]` in
`backend/.env` when no value is configured, and preserves custom values. You can also set it manually
to correct upside-down Trellis output. The three values are Euler XYZ angles in degrees.
The backend saves them as library placement defaults on newly generated assets. The PLY
and its bounding box stay in the original asset coordinates. Set `[0,0,0]` explicitly
to keep zero rotation through Dev Setup.

### Image generation passes

Use `generate_image` with `input.prompt` or `edit_image` with `input.prompt` and
`input.image`. An edit can use a ready Library image or the output of an earlier pass.
The subsequent `generate_3dgs` pass can use the published image through a pass reference.
For local inference setup, see the [job worker](../job_worker/README.md).
