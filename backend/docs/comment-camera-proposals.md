# Camera route and pass-job drafts in comment proposals

Use the existing comment-thread `scene-diff` GET/PUT, pending discovery and editor-only `scene-diff/apply` POST. The OpenAPI operation IDs and permissions do not change. The local agent can replace the proposal, not apply it; the ordinary **Apply changes** button is the commit boundary.

## Supported changes

| Operation | Exact authored state | Preview |
| --- | --- | --- |
| `set_trajectory` | One complete, ordered nonempty replacement `segments` list (up to 16). Spline (`kind`, UUIDv4 `id`, 2–16 saved `anchor_ids`, optional `tension`) and spiral (`kind`, UUIDv4 `id`, saved `start_anchor_id`, `center_anchor_id`, `end_anchor_id`, optional `turns`, `direction`, `radial_law`, `axial_law`). Existing same-project segment IDs can be reused. No new anchors, route deletion, or granular segment, track or keyframe operations. | Before is the compiled saved route (possibly empty); After is the new route compiled with the existing camera and motion tracks. The current side drives the line, Camera View and playback. The comparison does not expose saved track editing. |
| `set_pipeline_draft` | `{mode: "create" \| "replace", job_id, definition}`. `definition` is the canonical pass-job `JobDefinition` v1, scoped to this project with `project_id` required. `create` requires an unused job UUID; `replace` requires the existing project-owned **draft**, preserving its name. Passes are `generate_image`, `edit_image`, `generate_3dgs`, and `replace_anchor_with_asset`. Existing typed Library inputs and earlier named `$ref` outputs follow the job validator. A replacement pass must use an existing saved anchor in this project. | The thread displays the relevant side’s exact typed definition (Before has no draft for a creation). Apply writes a draft, not a queued job, and does not start execution or produce an output. |

A proposal may use at most one of each operation and may include other existing scene edits. Compatible independent previews remain visible on both sides. A competing trajectory or job ID is not stacked on the same slot. One Apply commits only the chosen proposal. A separate direct Jobs action is required to start a saved job.

`camera_projection` is absent from ordinary proposals, `null` when the saved dependencies are no longer compatible, or `{scene_revision, trajectory, pipeline}`. Each populated section has `before` and `after`; `trajectory` contains the real `CompiledTrajectory`, and `pipeline` contains `job_id`, `name`, and `definition` only. It never contains pass execution, generated output, or runner settings. The projection is tied to the exact proposal revision and checked under the normal project revision lock. A change to a saved job definition can invalidate the projection even without advancing the project revision.

Public viewers can compare trajectory-only proposals for readable projects. Pipeline definitions can contain private prompts and Library references, so any proposal containing one is private as a whole; public preview file access does not expose its assets. The saved comment still follows its normal visibility rules.

## What is not a pipeline setting here

The historical `command_pipelines`/`pipeline_events` tables are not an authoring API. Current pass results belong to job completion and cannot be authored or rewritten in a proposal. To use an already produced Library file in the scene, use the existing exact `asset_id`/`file_id` model operations. Render graph wiring, personal settings, camera-track editing, job execution, and the built-in agent integration are outside this contract.

## Rollout

No DB migration: new unapplied proposals use new discriminators and a versioned projection in the existing proposal JSON. Ship the backend and matching generated frontend/CLI before allowing authors to publish these operations. An older backend cannot read a pending row carrying the new discriminator; do not treat a code-only rollback over such rows as writable. Resolve or withdraw affected pending drafts on the compatible version before rolling back, or keep the compatible backend serving them. Applied routes and inert job definitions use existing canonical tables; terminal proposal rows retain the existing receipt and discard operations.
