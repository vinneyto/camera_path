# Camera routes, timelines and pass-job drafts in comment proposals

Use the existing comment-thread `scene-diff` GET/PUT, pending discovery and editor-only `scene-diff/apply` POST. The OpenAPI operation IDs and permissions do not change. The local agent can replace the proposal, not apply it; the ordinary **Apply changes** button is the commit boundary.

## Supported changes

| Operation | Exact authored state | Preview |
| --- | --- | --- |
| `set_trajectory` | One complete, ordered nonempty replacement `segments` list (up to 16). Spline (`kind`, UUIDv4 `id`, 2–16 saved `anchor_ids`, optional `tension`) and spiral (`kind`, UUIDv4 `id`, saved `start_anchor_id`, `center_anchor_id`, `end_anchor_id`, optional `turns`, `direction`, `radial_law`, `axial_law`). Existing same-project segment IDs can be reused. No new anchors, route deletion, or granular segment editing. | Before is the compiled saved route (possibly empty); After is the new route compiled with the effective camera and motion tracks. |
| `add_timeline` | `timeline`: add an absent keyed track with its first authored key, or add static LiDAR settings. | Show the new track and its marker(s) on After. |
| `remove_timeline` | `timeline: {kind}` for a keyed singleton; `timeline: {kind: "lidar", id}` for the exact saved or earlier-proposed LiDAR presence entry. Remove only that track, its defaults and keys. | Hide only the named track on After; the trajectory still plays. |
| `add_keyframe` | `keyframe`: typed key on an already-present keyed track, with a fresh ID. | Place the new marker and evaluate the edited track on After. |
| `remove_keyframe` | `timeline` (keyed track kind) and exact `keyframe_id`. | Remove the marker and evaluate the remaining keys/defaults on After. |
| `set_pipeline_draft` | `{mode: "create" \| "replace", job_id, definition}`. `definition` is the canonical pass-job `JobDefinition` v1, scoped to this project with `project_id` required. `create` requires an unused job UUID; `replace` requires the existing project-owned **draft**, preserving its name. Passes are `generate_image`, `edit_image`, `generate_3dgs`, and `replace_anchor_with_asset`. Existing typed Library inputs and earlier named `$ref` outputs follow the job validator. A replacement pass must use an existing saved anchor in this project. | The thread displays the relevant side’s exact typed definition (Before has no draft for a creation). Apply writes a draft, not a queued job, and does not start execution or produce an output. |

A proposal may use at most one `set_trajectory` and one `set_pipeline_draft`; granular edits may be repeated within the existing operation limit. Compatible independent previews remain visible on both sides. A route or track proposal uses the same compiled-camera slot: separate proposals changing that slot are not stacked, even if they name different tracks. One Apply commits only the chosen proposal. A separate direct Jobs action is required to start a saved job.

## Timeline payloads and ordering

Keyed kinds are `aim`, `orientation`, `depth_of_field`, and `speed`. An `add_keyframe.keyframe` or keyed `add_timeline.timeline` contains `kind`, a fresh canonical UUIDv4 `id`, `path_position` (normalized 0–1), and the native create fields:

- `aim`: `aim` (`follow_path` with direction, or `look_at_point` with a saved `scene_point_id`), and optional `interpolation_to_next`.
- `orientation`: `orientation` (finite `yaw_deg`, `pitch_deg`, `roll_deg` offsets), and optional `interpolation_to_next`.
- `depth_of_field`: optional `focus` (center-weighted or saved scene-point focus), `focus_range_scale`, and `bokeh_scale`.
- `speed`: positive `speed` and optional `interpolation_to_next`.
- For static LiDAR, `add_timeline.timeline` instead contains `kind: "lidar"`, a fresh presence `id`, and optional `vertical_fov_deg`, `horizontal_resolution`, and `vertical_resolution`. It has no `path_position` or keyframe operations.

Each keyed singleton is identified by its project and kind, not its timeline display index. There is no separate empty-track row. It is present if it has keys or non-default track settings (aim/up, orientation or speed); without either, it is absent. Adding a timeline starts a keyed track with its first real key; subsequent `add_keyframe` operations see that track immediately. Removing the last key from a track with otherwise default settings leaves it absent. Removing a track resets just its own settings to canonical defaults. Key IDs are scoped to the project and track and cannot be reused within the same draft, even after removal.

A granular edit requires a saved or earlier-proposed route. Replay camera and route operations in order: a removed track is unavailable until re-added, a duplicate path position is invalid unless released by an earlier removal, and an aim or focus target must be an existing scene point in this project. The final state is compiled with the normal trajectory validator. Edits to reviewed route, tracks or referenced points invalidate the stored projection; the existing reviewed project/draft revision pair and writer transaction also guard Apply. Invalid or stale edits leave the saved scene and proposal receipt unchanged.

`camera_projection` is absent from ordinary proposals, `null` when the saved dependencies are no longer compatible, or `{scene_revision, trajectory, pipeline}`. Each populated section has `before` and `after`; trajectory sides contain the real compiled route, plus the exact `lidar_timeline` when granular edits are present. The active side drives the read-only timeline lanes, markers, route, Camera View and playback. The pipeline section contains `job_id`, `name`, and `definition` only. It never contains pass execution, generated output, or runner settings. The projection is tied to the exact proposal revision and checked under the normal project revision lock. A change to a saved job definition can invalidate the projection even without advancing the project revision.

Public viewers can compare route and timeline proposals for readable projects. Pipeline definitions can contain private prompts and Library references, so any proposal containing one is private as a whole; public preview file access does not expose its assets. The saved comment still follows its normal visibility rules.

## What is not a pipeline setting here

The historical `command_pipelines`/`pipeline_events` tables are not an authoring API. Current pass results belong to job completion and cannot be authored or rewritten in a proposal. To use an already produced Library file in the scene, use the existing exact `asset_id`/`file_id` model operations. Render graph wiring, personal settings, job execution, and the built-in agent integration are outside this contract.

## Rollout

No DB migration: new unapplied proposals use new discriminators and a versioned projection in the existing proposal JSON. Ship the backend and matching generated frontend/CLI before allowing authors to publish these operations. An older backend cannot read a pending row carrying the new discriminator; do not treat a code-only rollback over such rows as writable. Resolve or withdraw affected pending drafts on the compatible version before rolling back, or keep the compatible backend serving them. Applied routes and inert job definitions use existing canonical tables; terminal proposal rows retain the existing receipt and discard operations.
