# Native timeline visibility fixture

From `frontend/` with the locked dependencies and Playwright's Chromium installed:

```sh
# RED diagnostic: show the old native ordering / pick disagreement.
node scripts/timeline-visibility-spark-witness.mjs
# GREEN: the same real Spark + WebGL draw and raycast with the native owner.
node scripts/timeline-visibility-spark-witness.mjs --owner
# Mount SceneViewport, SceneContents and SceneModels using synthetic compiled reads.
node scripts/timeline-visibility-spark-witness.mjs --mounted
# Mount the actual WebGPU pipeline (mesh visibility, not native tile splats).
node scripts/timeline-visibility-spark-witness.mjs --mounted --webgpu
# Scoped regressions: hold a live placement move and outlast the Spark exit deadline.
node scripts/timeline-visibility-spark-witness.mjs --mounted --held-edits
node scripts/timeline-visibility-spark-witness.mjs --mounted --late-exit
# Diagnostic only: a second default-framebuffer draw changes the active pixels.
node scripts/timeline-visibility-spark-witness.mjs --owner --capture-conflict
```

The WebGL witness holds Spark's real sort readback and samples the actual
canvas. The mounted fixture drives project elapsed seconds through the existing
playback action and seeds the normal compiled-query cache in synthetic mode. Clicks
exercise R3F surface hit provenance; separate shared raycasts check selection.
The control geometry must remain unchanged, and an independently hidden child
must stay hidden when the group shows. This is not a Next route, actual saved
visibility authoring, or physical GPU/device acceptance. The fixture accepts no
writes and requires no API server in synthetic mode. Use `CP_EDITOR_CHROMIUM_PATH` if the pinned
Chromium binary is not installed at Playwright's default location.

Separately, run `CP_TEST_VISIBILITY_AUTHORING_UI=1 CP_TEST_VISIBILITY_BROWSER=1`
with `integration/tests/test_visibility_authoring_ui.py` in the disposable HTTP
harness. This saves with the mounted form and real Next proxy handler, checks
SQLite and compiled readback, then opens a fresh Spark/WebGL viewport that reads
the saved scene and timeline over HTTP (no injected query data). It asserts
pixels and picks just before and at the saved key and on backward seek. This
does not run a production Next build or qualify WebGPU tile splats.

The held-edit case uses the same mounted model root and world translation as
manual Explode, not the drag-handle UI. Picks must fail closed if the old
foreground geometry cannot be verified; do not ray through it to a new target.

The capture diagnostic asserts the known cross-owner violation: drawing a
different sample to the default framebuffer replaces the interactive pixels
even if the callback is called a capture. Ordinary screenshot capture must
read an already admitted frame, without submitting another default-framebuffer
draw. This diagnostic is not screenshot acceptance or a capture-path fix.
