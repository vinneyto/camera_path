# Group focus browser fixture

Run from `frontend/` with locked dependencies and an installed Playwright Chromium:

```bash
CP_TEST_SCENE_GROUPS=1 CP_GROUP_RENDERER=webgl node scripts/scene-groups-browser.mjs
CP_TEST_SCENE_GROUPS=1 CP_GROUP_RENDERER=webgpu node scripts/scene-groups-browser.mjs
CP_TEST_SCENE_GROUPS=1 CP_GROUP_RENDERER=webgl CP_GROUP_SPLATS=1 node scripts/scene-groups-browser.mjs
CP_TEST_SCENE_GROUPS=1 CP_GROUP_EXPLODED=1 CP_GROUP_RENDERER=webgl node scripts/scene-groups-browser.mjs
CP_TEST_SCENE_GROUPS=1 CP_GROUP_EXPLODED=1 CP_GROUP_RENDERER=webgpu node scripts/scene-groups-browser.mjs
```

Set `CP_EDITOR_CHROMIUM_PATH` to an existing browser if the pinned binary is unavailable. `CP_GROUP_CAPTURE_DIR` optionally writes canvas PNGs to a private directory. The runner binds only to loopback. It mounts the actual host viewport, scene objects/tree, direct grouping actions, renderer adapters, and native selection handlers. The only model bytes are synthetic GLBs and an optional synthetic three-splat PLY. All API traffic is isolated; the in-browser fixture API serves canonical readbacks and checks actual generated-client POSTs and their `If-Match` headers. Its updates are not a substitute for the backend's real HTTP/SQLite transaction tests.

Checks cover: immutable sheared transform and loaded mesh identity; one group outline and gizmo; real GLB load held across distinct asset owners and one loading ring; nested canvas double-click and one-level Escape; equal matched pixels at different outside depths; normal in-scope pixels; outside non-picking; clean restoration; exact root-scope modifier selection of the group owner (and of the member only after entering the group); refresh after Group/Ungroup of two distinct root placements; and no guest hierarchy mutations. Cross-parent grouping is covered separately by `integration/tests/test_scene_groups.py` against real HTTP/SQLite. Auth discovery and refresh use the mounted provider's real session query against the fixture, including an editor revalidation before grouping and a guest 401. This fixture does not test the actual proposal-adapter HTTP endpoints or publishing a GLB decomposition.

The exploded inspection lane uses an oblique camera and a separately sheared
nested group with two visible children. It checks world-metre spread in three
directions, zero on retrace, off-center grab and re-grab, unchanged affine bases,
released spread, displayed selection, focus fog, pointer ownership and
cancellation, scope exit and reload. It asserts no browser mutation requests or
inspection `localStorage` edits, then separately runs the regular Group/Ungroup
mutations. `CP_GROUP_CAPTURE_DIR` additionally saves labelled assembled/exploded
viewport PNGs. Rendering is headless Chromium with software SwiftShader;
the WebGPU lane rejects WebGL fallback. Synthetic mesh pixels are verified, not
hardware performance.

The exploded lane also releases a held child GLB during a live drag and
verifies pose continuity through pointer-up, re-grab, and authoring suspension.
Its separate positive-control test checks that a strong grouped point light
affects the fogged outside cube, then requires the exact outside pixel and
shadow-camera projection to stay unchanged while spreading. Set
`CP_GROUP_SPEC=late` or `CP_GROUP_SPEC=light` alongside `CP_GROUP_EXPLODED=1` to
isolate one regression plus the unchanged group-focus checks.

Set `CP_GROUP_SPEC=autoframe` alongside `CP_GROUP_EXPLODED=1` to exercise
load-driven camera framing. It mounts two fresh viewports with the same held,
wide GLB. The passive run must reframe when the GLB arrives. The interactive
run enters the group from the object tree without orbit and compares the
camera pose, projection, target and one-pixel drag slope across the same load.
It also checks refused capture, release/cancel, camera reset, subsequent orbit,
fresh viewport framing and no mutation requests.

Set `CP_GROUP_SPEC=viewport` alongside `CP_GROUP_EXPLODED=1` to exercise local
canvas resizing during native capture without changing window size. The test
also changes layout and dispatches input in the same JavaScript task, before
any resize notification: an origin-only shift on move and a width change on
up both restore the prior nonzero spread. The retired presses do not reach
the scene, and a fresh drag still commits normally, with no mutation requests.
