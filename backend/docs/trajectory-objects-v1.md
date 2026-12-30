# Independent trajectory objects and camera tracks (v1)

## Authoring

Read the project revision and full compiled geometry using
`GET /api/v1/projects/{project_id}/trajectory/compiled`. Replace the collection
using `PUT /api/v1/projects/{project_id}/trajectory-objects` with the revision
ETag in `If-Match`:

```json
{"trajectory_objects":[{"id":"curve-a","name":"Arc","segments":[
  {"p0":[0,0,0],"p1":[0,4,0],"p2":[4,4,0],"p3":[4,0,0]}
]}]}
```

IDs belong to the project. Reuse an ID for edits. Omitted curves are deleted
(with destructive permission) unless any position/orientation key references
them, in which case the entire write is rejected. The collection is separate
from the legacy single route. Curves are directed, connected cubic Bézier
segments; start/end are the first p0 and last p3. Native curve arc tables
subdivide even straight non-uniformly parameterized cubics. They approximate
distance numerically rather than using a waypoint index or raw parameter.
Adding unreferenced geometry does not start playback or set duration.

A project may contain at most 128 trajectory objects, 256 cubic segments
across the collection, and 32,768 compiled native arc samples (including curve
start/end samples). The adaptive compiler rejects a write before saving if
this project-wide budget would be exceeded; simplify the geometry or split
it into separate projects. Derived tables are cached in-process for four
geometry collections, keyed by the actual curve IDs, control points and
compiler tolerance, so reading the project or editing other tracks does not
recalculate unchanged native geometry. The geometry limits apply to offline
conversion too; an oversized legacy route remains unmodified and is reported
as a failed conversion.

Patch the seconds timeline with the next revision ETag, e.g.:

```json
{
  "duration_seconds":10,
  "camera_position":{"kind":"camera_position","keys":[
    {"id":"p0","time_seconds":0,"value":{"kind":"trajectory","trajectory_id":"curve-a","u":0}},
    {"id":"p1","time_seconds":5,"value":{"kind":"trajectory","trajectory_id":"curve-a","u":1}}
  ]},
  "camera_orientation":{"kind":"camera_orientation","keys":[
    {"id":"o0","time_seconds":0,"value":{"kind":"look_at","target":[2,2,-3]}}
  ]},
  "camera_fov":{"kind":"camera_fov","keys":[
    {"id":"f0","time_seconds":0,"fov_degrees":45},
    {"id":"f1","time_seconds":7,"fov_degrees":65}
  ]}
}
```

Use the agent CLI operations `replaceTrajectoryObjects`, `patchProjectTimeline`
and `getCompiledTrajectory` with `--project-id`, `--if-match` and
`--json path/to/body.json` as appropriate. Position values can also be
`{"kind":"world","position":[x,y,z]}`; orientation can use
`{"kind":"quaternion","quaternion":[x,y,z,w]}` (unit quaternion), or the same
trajectory reference for forward facing. Interpolations: linear (default),
smoothstep, hold. First and last values are held outside the key range.
Same-curve interpolation uses arc fraction; other position pairs use XYZ.
Same-curve orientation uses the forward tangent, same-look-at pairs interpolate
the target from the current position, and mixed rotations use shortest-path
SLERP. World Y is up, world X is the fallback near vertical, and identity is the
coincident-target fallback. These conventions are stateless. A native track
overrides the corresponding legacy driver, and a null native track reverts to
the existing source. The default native orientation with no legacy or authored
rotation is identity; existing default vertical FOV is 50 degrees.
Legacy DoF and scene tracks are unchanged.

## Offline migration

Stop backend writers and take a consistent SQLite backup (for example, use
SQLite's `.backup` command; a copy of only the main DB file while WAL writers
run is not sufficient). Store the pre-upgrade database and associated assets
as part of the ordinary deployment backup. Rehearse on a disposable copy.
Run the Alembic schema upgrade first, then from the backend directory:

```sh
uv run python -m camera_path.migrate_trajectory_objects_v1 --database /path/to/rehearsal.sqlite --project PROJECT_ID
uv run python -m camera_path.migrate_trajectory_objects_v1 --database /path/to/rehearsal.sqlite --project PROJECT_ID --apply
# repeat without --project to process all projects
```

No `--apply` opens SQLite in read-only mode; nothing is written to project rows.
The report lists migrated (planned in dry run), skipped and failed projects,
and exits nonzero on failures. Each application commits one project atomically.
The UUIDv5 is deterministic per project. An existing migrated ID is skipped;
a collision with an authored curve fails. A project without a legacy route
is skipped. Invalid/disconnected legacy geometry fails without editing that
project, rather than silently joining discontinuous curves.

The migration saves the exact compiled cubic geometry and archives the original
semantic segments and anchors. Existing legacy segments, keyframes, speed,
clock settings, disabled motion, aim/orientation, defaults, DoF, comments and
proposal/history records remain intact. The existing evaluator still owns
legacy motion and preserves the entire legacy compiled snapshot except revision.
The native migrated curve is a reusable snapshot; editing the legacy route
does not retarget native references. When the native and legacy curve geometry
coincide the viewport avoids drawing it twice. This means legacy proposals and
history continue to refer to the original route, not a new ID.

Review the report before restarting writers. On a failed conversion, fix the
legacy project on a rehearsal copy and retry. To roll back a deployment with
native data, restore the consistent pre-upgrade backup and prior backend; do not
attempt a lossy schema downgrade. The schema downgrade refuses projects with
saved native camera tracks even when there are no curves. It also refuses
history containing native curve or camera changes, since the older replay
engine cannot safely restore them.
