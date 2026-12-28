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

New projects created by the editor send `timeline_duration_seconds: 10` on
`POST /api/v1/projects`. This starts a saved clock with **no** motion track;
adding route geometry alone does not make the camera move. Clients can opt in
with any positive initial duration, or omit the field to retain legacy creation.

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
  until the instant the next key takes effect. End values extend outside the keyed interval.
- Timed orientation keeps the project static default when its track is empty. Timed
  DOF cuts at keys and can be empty, center-weighted, or reference a saved scene point.
  Missing targets after a legacy point removal use a presentation-only center-weighted
  fallback; the authored reference is not rewritten. Existing static aim, orientation,
  speed and LiDAR are not fabricated as new timed keys.
- Legacy interpolation is preserved by `getProjectClock`'s exact historical 512-cell
  inverse time map; inherited channels evaluate in their original domain under that
  map. Authors do not get a visually inaccurate piecewise-linear approximation of
  the legacy curve between event timestamps. Legacy route-editing lanes remain
  route-relative compatibility tools and map their cursor into the same clock.
- An unversioned legacy aggregate response does not gain a timeline field. The
  additive SQLite table cascades on project deletion and is cleared by project reset.
  A schema downgrade refuses to discard authored data. Do not enable seconds authoring
  until the serving backend understands this contract; an old backend can ignore the
  new row even though its legacy reads and writes work.
- Camera proposals keep their original immutable stored projection and conflict
  basis. The current independent timeline is attached to each proposed route side in
  the same read transaction at the review revision. It does not publish or apply a
  new operation kind. Apply still compares the old typed operations with the exact
  reviewed proposal and project revisions.

## Extension seam; no effect writers in this issue

`@camera-path/types/timeline-presentation` defines shared saved targets and property
channels. `sampleSecondsTrack` reads a single ordered channel from absolute time;
`composeTimelinePresentation` independently folds the resulting property samples
for a frame, rejecting two owners of the same target/property. Property absence means
no contribution, not resetting a sibling or saving a new value. The renderer must
compose from canonical assembled data every frame, not mutate saved transforms or
shared materials. Use the same composed presentation transform for rendering and picking.

| Follow-up | Sample | Composition rule |
| --- | --- | --- |
| #485 Visibility | `visible` for a saved placement/group | Visibility is a gate, independent of opacity or transforms. Ancestor gates also apply. |
| #486 Fade | `opacityFactor` for a saved placement/group | Multiply authored per-instance opacity by active factors; never change shared material opacity. |
| #487 Drop | `worldOffset` for a saved placement/group | Add to the assembled world transform after deriving radial offsets; never accumulate between frames. |
| #488 Explode | `radialSpread` for a saved group only | Resolve the assembled group geometry and its direct members as in transient inspection; compose their radial offset with drop, not with saved member transforms. |

The follow-ups own their typed persistence/authoring variants, permission checks,
renderer wiring and applicable picking policy. The foundation enables none of them.
