# Project seconds timeline (#484)

## Wire contract

`GET /api/v1/projects/{id}/trajectory/compiled` continues returning route geometry,
legacy channels and **legacy** `duration_seconds` under its project ETag. Its optional
`timeline` envelope is the authored project clock, in seconds. Its absence is the
transition marker: a playable legacy route uses its old duration and implicit legacy
camera-progress track; an empty/zero-length route uses a 10-second project clock and
no camera motion. Missing compiled data likewise permits an inert 10-second clock.
Reading or playing does not write or backfill rows. Project playhead, playing state and
frame samples are local; a reloaded project starts at zero.

The editor's timeline is playback-only. It uses the displayed compiled trajectory
and LiDAR presence, including the selected proposal presentation. It reserves no
space when there is no track. An explicit seconds track is still a track when
disabled or empty; it can retain keys or suppress legacy playback. Legacy motion
requires a playable route, and default placeholder settings alone don't count.
Configured legacy lanes and LiDAR are still shown. Eligible visibility tracks
also count without a route; retired visibility tracks do not. The duration by
itself does not create a track.

Project creation checks `GET /api/v1/capabilities/project-timeline` (`version: 1`,
no store). With verified support, editor creation sends `timeline_duration_seconds: 10`
on `POST /api/v1/projects`. This starts a saved clock with **no** motion track;
adding route geometry alone does not make the camera move. A predecessor API
returning 404 gets the legacy create payload with no timeline field. Outages and
unrecognized capability responses do not authorize a new-contract write. Clients
can opt in with any positive initial duration or keep legacy creation by omission.

`PATCH /api/v1/projects/{id}/timeline` (CLI: `patchProjectTimeline`) takes an editor
session or Agent key and the exact `If-Match` of the edited compiled snapshot. It
returns the same compiled shape at the committed ETag. For example:

```json
{
  "duration_seconds": 8,
  "camera_progress": {
    "kind": "camera_progress",
    "enabled": true,
    "keys": [
      {"id":"stay","time_seconds":0,"progress":0.12,"interpolation_to_next":"hold"},
      {"id":"go","time_seconds":2,"progress":0.12,"interpolation_to_next":"smoothstep"},
      {"id":"end","time_seconds":8,"progress":1}
    ]
  },
  "orientation": {
    "kind":"camera_orientation",
    "keys":[{"id":"turn","time_seconds":2,"orientation":{"yaw_deg":25}}]
  }
}
```

- Omission leaves a field unchanged. `"legacy"` reselects that legacy source
  (available for camera progress, orientation, and DOF). Explicit `null` removes
  camera progress without deleting its route or other tracks. Supplying the former
  authored track restores its exact data; `enabled: false` is a reversible disable
  retaining all keys. Track or existing-key removal by an Agent key requires the
  existing destructive permission. Authored tracks never create, reshape, or save a route.
- The first overlay write uses the old playable duration unless one is supplied.
  Thereafter the project duration is independent of route length and speed; old
  clients can continue changing legacy resources. Shrinking past a retained authored
  key rejects the whole write rather than deleting or stretching keys. The clock
  clamps to its bounds, including on backward seeks. Keys are sorted strictly by
  seconds with unique IDs per track, not globally. A hold uses the preceding value
  until the instant the next key takes effect. Camera/DOF end values extend outside
  their keyed intervals; this is not a default for object effects.
- In Camera view, an authored orientation track can drive rotation without a route
  or active progress. When entering stationary Camera view, yaw/pitch/roll are local
  offsets from the manual camera's rotation. When established motion stops, keep the
  last driven position and the path-aim basis **before** either legacy or seconds
  yaw/pitch/roll. With no contributor the displayed pose stays untouched. A seconds
  sample applies its offsets once to that basis, not to the previous frame. Only
  active progress writes camera position. Changing the displayed project, route or
  resolved aim retires the old basis; stationary rotation then uses the manual
  entry rotation until a new moving pose supplies its own basis. Seconds-only edits
  can advance the aggregate revision without changing that basis scope.
  Empty and legacy orientation selections do not drive a stationary camera; they
  still supply the established static/legacy orientation when a route drives a pose.
  Returning to Orbit view restores the prior manual view.
- Timed DOF cuts at keys and can be empty, center-weighted, or reference a saved
  scene point. Missing targets after a legacy point removal use a presentation-only
  center-weighted fallback without rewriting the saved reference. To repair it,
  patch the key's focus to an existing point or the center-weighted kind. A write may
  retain the same missing reference on the same saved key ID; a newly assigned reference must
  identify a point in the current project. Existing static aim, orientation, speed and
  LiDAR are not fabricated as new timed keys.
- Legacy interpolation is preserved by `getProjectClock`'s exact historical 512-cell
  inverse time map; inherited channels evaluate in their original domain under that
  map. Authors do not get a visually inaccurate piecewise-linear approximation of
  the legacy curve between event timestamps. The read-only legacy lanes remain
  route-relative and map their cursor into the same clock.
- An unversioned legacy aggregate response does not gain a timeline field. The
  additive SQLite table cascades on project deletion and is cleared by project reset
  **with a compatible API**. A schema downgrade refuses to discard authored data.
- Camera proposals keep their original immutable stored projection and conflict
  basis. The current independent timeline is attached to each proposed route side in
  the same read transaction at the review revision. It does not publish or apply a
  new operation kind. Apply still compares the old typed operations with the exact
  reviewed proposal and project revisions.

## Seconds Camera Aim (#516)

When the capability response advertises `seconds_camera_aim`, write the
`aim` field with a `camera_aim` track on the existing revision-checked
timeline endpoint. Each key has an ID, `time_seconds`, `aim` with a saved scene
point or forward/backward route direction, and optional
`interpolation_to_next`. Send `"aim": "legacy"` to restore route-relative
Camera Aim. The expanded timeline displays read-only keys.

The camera resolves each key against the route pose at that second. With no
active Camera Progress, it rotates in place at the start of the route. Between
keys it interpolates unwrapped heading and elevation around the authored world
up, with a positive turn for an exact half-turn tie. A vertical key keeps its
heading, and a coincident or deleted target inherits the nearest applicable
aim in key order. Holds cut at the next key. The existing Orientation track
adds local yaw, pitch and roll after Aim. Changing Speed or progress does not
move the keys' times. This mode requires a route for the key poses.

## Legacy agent operations

The legacy lanes retain their own read, settings and keyframe operations. Discover
the exact operation names with `camera-path-agent operations`. Read the relevant
lane with `--with-etag` and send that exact ETag on a reviewed write with `--if-match`.

| Lane | Read | Configure | Delete/reset |
| --- | --- | --- | --- |
| Speed | `getSpeedTimeline` | `updateMotionProfile` | `deleteSpeedTimeline` |
| Aim | `getAimTimeline` | `updateCameraTrack` | `deleteAimTimeline` |
| Orientation | `getOrientationTimeline` | `updateCameraOrientation` | `deleteOrientationTimeline` |
| Depth of field | `getDepthOfFieldTimeline` | `createDepthOfFieldTimeline` | `deleteDepthOfFieldTimeline` |
| LiDAR | `getLidarTimeline` | `setLidarTimeline` | `deleteLidarTimeline` |

`create`, `update` and `delete` operations ending in `SpeedKeyframe`,
`CameraAimKeyframe`, `CameraOrientationKeyframe`, or `DepthOfFieldKeyframe` address
the legacy keys. LiDAR has a single static presence entry, managed by its lane
operations rather than by interpolated key CRUD. Removal requires the existing
destructive permission.

## Rollout and rollback fence

Migrate and verify the serving API before enabling the new client and authoring.
The old client works against the upgraded API for legacy projects but ignores the
overlay on opted-in projects, replaying only the legacy clock/pose. The playback-only
client reads old API results as legacy data. Treat a
capability probe and its write as targeting one coherent API revision; do not serve
old and new API workers concurrently under the same origin during the switch.

Before the first overlay write, the additive migration leaves legacy records intact.
After **any** overlay write (including new-project opt-in), neither predecessor API
code nor the predecessor viewer is a faithful rollback. In particular, predecessor
API reset returns success but does not clear the overlay table. Rolling forward after
that reset can show the old seconds duration/tracks on an otherwise reset project.
Do not roll back to the predecessor as a writable service with authored rows. Keep a
timeline-aware API or use an explicitly approved recovery from a verified backup;
do not silently delete, rewrite, or backfill legacy resources or authored overlays.

## Visibility tracks (#485)

Visibility uses the same `PATCH /api/v1/projects/{id}/timeline` and `If-Match`
as the rest of the seconds overlay. Verify `visibility_tracks: true` on the
fresh, `no-store` timeline capability response before authoring. `version: 1`
alone describes the #484 clock and does not authorize visibility authoring.
For CLI authoring, read `getCompiledTrajectory` with `--with-etag` and use
`patchProjectTimeline --if-match` with that exact revision. For example, with a
saved group whose placement ID is `group-id`:

```json
{
  "visibility_tracks": [
    {
      "property": "visible",
      "target": {"kind": "group", "id": "group-id"},
      "enabled": true,
      "keys": [
        {"id": "hide", "time_seconds": 2, "value": false},
        {"id": "show", "time_seconds": 6, "value": true}
      ]
    }
  ]
}
```

- Targets are saved scene placements (`placement`, including primitives and
  Library-backed models) or real group containers (`group`) in this project.
  Asset/file IDs, preview-only objects, lights and skyboxes are not eligible.
  A missing, foreign, or wrong-kind target is rejected as 422 without resolving
  the object outside the project. One visibility track owns each target ID.
- Keys have distinct IDs within their track, strictly increasing finite numeric
  times in `[0, duration_seconds]`, and JSON boolean values. A duration reduction
  must still fit all retained keys, including disabled or stale tracks. Track
  keys are steps: nothing overrides saved visibility before the first key; the
  latest value at or before the playhead holds until the next key. Group hide
  gates descendants; group show does not force an independently hidden child to
  show. Empty and disabled tracks contribute nothing. A frame sample is
  presentation-only and does not save visibility, transforms or materials or
  supply/reset other properties.
- Omit `visibility_tracks` to leave the property alone. A supplied list replaces
  the complete visibility selection; `[]` removes all visibility tracks, while
  `null` is invalid. `keys: []` keeps an empty lane; `enabled: false` preserves
  keys. Removing a track (even an empty one) or an existing key requires the
  ordinary destructive Agent-key grant, or an editor session. Other #484
  authorization and revision behavior are unchanged. Any first overlay write
  follows the existing duration seeding rule. Project reset deletes the overlay;
  removing visibility alone does not reset the clock, route or other tracks.
- The PATCH receipt and compiled GET carry the same `timeline.visibility_tracks`
  at the saved project ETag. Deleted, ungrouped or otherwise ineligible targets
  do not enter that list. Their original tracks are retained separately in
  `timeline.stale_visibility_tracks`, for repair only. With a full replacement,
  include those unchanged entries in `visibility_tracks` to retain them, or
  omit them from that list to remove them. A reused placement ID does not revive
  a retired track; remove it and deliberately author again at the new ETag.
  Both arrays are omitted when empty. A legacy project without an overlay still
  omits the entire `timeline`; readback does not create one.

The timeline shows eligible visibility tracks and their **Show** or **Hide**
keys as read-only information. Selecting a key seeks the shared clock without
authoring or saving. The viewport samples the eligible saved list only at a
revision paired with the displayed scene. Before/After uses that
revision's saved tracks against each side's displayed hierarchy; a proposal
cannot revive a retired target or read visibility from an older camera
projection. Disabling or removing the input restores authored visibility on
the next admitted frame. This does not save transforms or change manual Explode.

Ordinary comment photos copy what is already on screen, even during a held
visibility change. They do not wait for readiness or start a draw. With active
visibility, explicit Spark/WebGL comparison photos require the exact selected,
ready, already-admitted side; an unmatched frame is not an alternate target.
WebGPU comparison photos with active visibility have no matching retained-side
copy in this change. `window.editor.capture()` still targets a canonical view
without transient scene edits. While visibility is active or being restored,
it fails rather than copying the displayed comparison/inspection or drawing
over its pick-owned pixels. Without an active or restoring contribution, the
original queued capture paths remain available.

### Native Visibility targets

When `native_visibility_tracks` is advertised, Visibility also accepts
`light`, `skybox`, `text_label`, `distance_measurement`, and
`area_measurement` as the target kind. Use the entity ID returned by its
saved project resource. A deleted entity's track remains stale for repair.
Visibility changes are presentation-only. A measurement's geometry and badge
share a gate, and scene lighting and backgrounds use the rendered sample.

### Visibility rollout and rollback fence

There is no new SQL migration. This does **not** make old readers or writers
safe once a visibility track is saved. In a disposable SQLite round trip using
the playback-only predecessor (#504), its compiled
GET succeeded with the same ETag but omitted visibility. Its PATCH rejected a
visibility payload with 422, and an ordinary motion edit left the stored JSON
intact. Its successful duration-only timeline PATCH reserialized the overlay and
lost visibility. Rolling forward did not restore those keys.

Upgrade every serving API worker and verify a compatible consumer before
enabling visibility authoring. Do not mix older and visibility-capable workers
on the same database or origin after visibility is written. Do not use #504 as
a faithful read or writable rollback while such rows exist; use a compatible
backend or explicitly approved recovery with a verified backup.

## Extension seam

Install evaluators at construction in **one** `@camera-path/trajectory-math`
`createTimelineFrameRuntime<Source>(evaluators?)` per viewport at the displayed-frame
boundary (`SceneContents` selects the exact presentation; `SceneFrameCapture` and
its native renderer guards witness submission). `Source` is an immutable snapshot
with `readonly revision: number`. Its default `TimelinePresentationSource` (from
`@camera-path/types/timeline-presentation`) provides `readonly tracks` for keyed
inputs. Supply a typed source with the real resolved effect inputs for interval
effects rather than encoding them as synthetic keys. Call `prepare(source,
elapsedSeconds)` with the exact displayed side (including held/capture sides) and
the project clock's current, clamped seconds. Source identity changes when that
side or any of its inputs changes, even at the same numeric revision. Evaluators
must not read a newer canonical query or maintain independent playback state.

The exported `TimelinePresentationEvaluators<Source>` has optional slots
`visible`, `opacityFactor`, `worldOffset`, and `radialSpreadMetres`. For each
property `P`, its slot has this signature:

```ts
(source: Source, elapsedSeconds: number) =>
  readonly Extract<TimelinePresentationSample, { property: P }>[] | undefined
```

Each slot selects the admitted inputs for that property from `source` and calls
its effect sampler, returning only its present samples. The adapter/sampler must
omit disabled or empty tracks and unresolved/ineligible targets. Use `undefined`
or `[]` for no samples; `false`, `0` and `[0, 0, 0]` are valid sampled values.
Unregistered slots do nothing. The owner has **no fallback interval** and never
extends endpoints; for example, a visibility key at 2 s supplies no visibility at
1 s, and a Fade or Drop starting at 2 s supplies neither opacity nor offset at
1 s. Each effect defines its boundaries: Visibility can hold after its first key,
Fade owns its closed interval, Drop its start-inclusive/end-exclusive interval,
and Explode may explicitly use endpoint holds for its keyed distance. None of
those choices supplies a default for siblings. Two simultaneous samples for one
target/property are rejected rather than overwritten.

After the separate effect reviews, adapt `sampleVisibilityTrack(track, seconds)`,
`sampleMeshGroupFadeIn(input, seconds)`, and `sampleDirectionalDrop(input,
seconds)` by collecting their defined samples into the matching slots. Map a
defined `evaluateGroupExplode(track, seconds)` result to a group sample with
`property: "radialSpreadMetres"` and `value: sample.spreadMetres`; omit its null.

Pass the immutable `TimelinePresentedFrame` (`revision`, `elapsedSeconds`,
`placements`, `groups`) from `prepare` to native rendering. Call
`publishPresented(frame)` only for the exact prepared frame that actually drew;
superseded frames cannot publish. Picking uses the **identical object** returned by
`readPresented()`, not pending samples. A blocked or offscreen-only draw keeps the previous presented
snapshot. A viewport starts without a presented frame and retires the owner on teardown.
The effect follow-ups use that one snapshot to derive the same transient transforms
and eligibility for rendering and picking; they never modify saved transforms or
shared materials. #484 supplies the runtime contract and witness. #485 adds
visibility only; it adds no other effect fields or proposal operations.

| Follow-up | Sample | Composition rule |
| --- | --- | --- |
| #485 Visibility | `visible` for a saved placement/group | Visibility is a gate, independent of opacity or transforms. Ancestor gates also apply. |
| #486 Fade | `opacityFactor` for a saved placement/group | Multiply authored per-instance opacity by active factors; never change shared material opacity. |
| #487 Drop | `worldOffset` in world metres for a saved placement/group | Add to the assembled world transform after deriving radial offsets; never accumulate between frames. |
| #488 Explode | `radialSpreadMetres` in world metres for a saved group only | Use the assembled group/direct-member centers from manual inspection. Each ready off-center direct member translates by its normalized center-to-member direction × metres; its descendants inherit the translation. A coincident or unresolved center supplies no radial direction. Compose with independent drop. Zero is neutral; never pass metres as the manual inspection's dimensionless multiplier or change its drag behavior. |

The follow-ups own typed persistence/authoring, permissions, source admission
(including target kind, identity, and valid interval/key data), renderer wiring
and picking policy. Native draw admission belongs to the viewport owner, not to
the evaluators. The foundation enables none of the effects.

## Renderer boundary

Camera drive and track authoring are renderer-independent. Spark/WebGL does not
provide the scene-depth attachment used by the existing DOF pass: it can author
and retain DOF keys, but does not render their blur. The DOF pass is available only
on the depth-enabled WebGPU viewport.

## Fade-in tracks (#486)

Send `fade_in_tracks` to the same revision-checked timeline PATCH endpoint
after verifying that the capability response includes `fade_in_tracks: true`.
CLI agents can read it with `camera-path-agent getProjectTimelineCapability`.
The project panel plays and seeks these tracks. Authoring goes through the API.

```json
{
  "fade_in_tracks": [
    {
      "kind": "fade_in",
      "target": {"kind": "group", "id": "group-id"},
      "start_seconds": 2,
      "duration_seconds": 1.5
    }
  ]
}
```

One track can target each saved group, primitive mesh, or GLB placement.
The interval must fit within the timeline duration. During that interval the
factor eases from zero to one and multiplies each mesh material's opacity.
Group and child fades multiply. Outside the interval, the track contributes
no opacity factor. Gaussian splats do not inherit mesh opacity.

A supplied list replaces the Fade-in tracks. Omit the field to keep them.
Use `enabled: false` to keep a track without evaluating it. To retain an
unavailable track, include it unchanged from the compiled response's
`stale_fade_in_tracks`. Removing a track requires the destructive Agent-key
grant or an editor session. Apply the rollout fence above to APIs with this
effect field. Upgrade every API worker before enabling effect authoring. The
visibility-only predecessor can drop unknown fields on a valid overlay write.
This release preserves newer fields on read and refuses to edit those overlays
or retire their scene targets.

### Native annotation fades (#518)

When `annotation_fade_tracks` is advertised, use `fade_in_tracks` and
`fade_out_tracks` with a saved `text_label`, `distance_measurement`, or
`area_measurement` target. Fade-in holds zero before its start, and Fade-out
holds zero after its end. Both factors multiply when present. The result
multiplies native authored opacity for the geometry and its badge. Visibility
can hide a faded annotation at any time. Mesh and group Fade-in retains its
existing interval behavior, and Fade-out accepts native annotations only.

## Drop-in tracks (#487)

With `drop_in_tracks: true` on the capability response, send a
`drop_in_tracks` list on the same revision-checked timeline PATCH. For example:

```json
{
  "drop_in_tracks": [
    {
      "kind": "drop_in",
      "target": {"kind": "group", "id": "group-id"},
      "start_seconds": 2,
      "duration_seconds": 1.5,
      "distance_metres": 3,
      "direction": [1, 0, 0]
    }
  ]
}
```

The direction defaults to positive world Y. Any finite nonzero vector is
normalized. At the start, the group's parts are displaced by the full
distance in world metres. Smooth interpolation reaches zero at the end.
Outside the interval the track supplies no offset. Group and child offsets
add without changing relative rotations, scales, or saved transforms.

The same replacement, stale-target, enabled and authorization rules as
Fade-in apply to Drop-in. The compiled response includes
`stale_drop_in_tracks` when applicable.

### Drop-in rollout and rollback

Upgrade every serving timeline writer before enabling Drop-in authoring.
Capability discovery only describes the worker that answered the GET.
Older #512 builds can silently erase saved Drop-in during an unrelated timeline
write. The revised #512 rejects timeline writes once it sees an overlay field
it cannot interpret, preserving the stored data. Roll back writable service only
to a backend that supports the authored effects. This also applies to the CLI
and to workers on other instances.

## Animated Explode tracks (#488)

With `explode_tracks: true` on the capability response, send an
`explode_tracks` list on the timeline PATCH:

```json
{
  "explode_tracks": [
    {
      "kind": "explode",
      "target": {"kind": "group", "id": "group-id"},
      "keys": [
        {"id": "assembled", "time_seconds": 0, "spread_metres": 0},
        {"id": "expanded", "time_seconds": 2, "spread_metres": 1},
        {"id": "returned", "time_seconds": 4, "spread_metres": 0}
      ]
    }
  ]
}
```

Keys have distinct IDs and increasing seconds within the project duration.
Distances are non-negative world metres. Segments interpolate linearly by
default and may use `smoothstep` or `hold`. The endpoints hold outside
the keyed interval. Zero is assembled. The center and outward directions
come from the assembled group bounds, just as in manual group inspection.
Each direct member, including a subgroup, takes one radial translation.
Nested group effects and Drop-in add their offsets. Fade-in supplies
opacity independently.

The same replacement, stale-target, enabled and authorization rules as
Fade-in apply. Removing an existing Explode key also requires the destructive
Agent-key grant or an editor session.

Before enabling Explode authoring, upgrade every timeline writer. Builds that
predate the unknown-field guard can erase Explode keys when they save an
unrelated edit. The revised Drop-in backend preserves the overlay and rejects
writes to it. A writable rollback requires Explode support for projects using
these tracks.
