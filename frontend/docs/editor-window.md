# Browser control on the project editor

The normal `/projects/{projectId}` viewport installs `window.editor` when the renderer connects, or exposes an error status if the requested renderer is unavailable. The typed contract is [`EditorWindowApi`](../apps/host/src/ui/scene-editor/editor-window-api.ts). `/projects/{projectId}/agent-viewer` still exposes only its separate, read-only [`window.scene`](agent-viewer.md).

Read `editor.projectId` before using a handle. Navigation, project switches, renderer remounts and graphics context/device loss revoke it and its drafts, even if the same canvas recovers. Unfinished waits and captures reject. During loss `window.editor` reports the renderer error; after restoration, reacquire the new handle and await `ready()` before recreating any drafts. Starting a comment scene proposal review also removes `window.editor` immediately, including while review assets are loading and on either comparison side. Exiting review provides a new handle; it does not revive pending captures, drafts, or callbacks. This API inherits the browser session's permissions; it does not vend stores, API clients, credentials, or raw Three.js objects. Guests on the normal route can inspect the frame and move their own camera, but they cannot draft a comment.

## Camera and displayed frames

- `getCamera()`, `setCamera(pose)`, and `resetCamera()` use the mounted perspective camera and its actual OrbitControls. Use the existing **Orbit** view with playback stopped. For a camera write, exit any active tool other than Comment. These methods do not start or drive playback, change the trajectory, or write project data. User gestures can still move the view.
- `pose` has world-space `position` and `target` `[x, y, z]`, vertical `fov` in degrees, `zoom`, `near`, and `far`. This is a Y-up, look-at orbit pose, not a free roll or matrix override. Inputs must be finite and within the supported perspective range; coincident or effectively vertical sightlines are rejected rather than moved by OrbitControls' limits. `resetCamera()` restores `[4,3,6]` looking at `[0,0,0]`, FOV `42`, zoom `1`, clipping `[0.01,100]`. It does not refit assets. An explicit set or reset, like starting an orbit gesture, takes precedence over late initial model framing for that viewport.
- `getStatus()` distinguishes the requested renderer from the one that has actually produced usable canvas metadata; `renderer` is `null` until then. `ready()` returns the latest presented frame, or waits for the first one. `waitForFrame()` waits for a new frame after the call. Use it after `setCamera()` rather than using `ready()` as a barrier. These methods follow the active renderer, including on the trajectory view, and return a per-viewport increasing `sequence`. They return no pixels and do not wait for all assets, splat sorting or effects to converge. Use the viewport's ordinary loading/error cues for assets.
- `capture()` reserves the pixel slot immediately and copies the first usable frame presented after the call, even if `ready()` has not resolved yet. The limit is four seconds in total. The result is a PNG data URL with same-frame matrices and actual PNG `pixelWidth` and `pixelHeight`. Only one pixel capture may be queued across this API and the annotation tool. This is the composited GPU canvas, not a browser screenshot: DOM markers, panels, and CSS behind transparent pixels are not baked into the PNG. The copy may be downsampled to the existing annotation limits (4,096 pixels per side, 12 million pixels total); this does not change `sceneView`, which describes the actual source CSS viewport and drawing buffer. Its column-major view/projection matrices include the editor's timeline and comment framing offsets, and declare the backend's NDC depth convention. CSS/raster origins are top-left; projection to a raster point is `[(ndcX + 1) * width / 2, (1 - ndcY) * height / 2]`. Plain-text comments still omit optional `scene_view` metadata when the source raster exceeds the comment wire contract.
- Spark/WebGL copies in Fiber's after-render callback for the editor root, before the default framebuffer is discarded; WebGPU copies after the existing `RenderPipeline.render()` composite. There is no separate renderer and no preference change. The pipeline does not accept Three's WebGL2 fallback as WebGPU. A missing WebGPU API reports unavailable; an initialization failure follows the viewport's render-error path. Disconnected/lost contexts, unusable frames and waits that time out fail rather than returning an invented frame. Waits are bounded to four seconds; callers starting on a slow route should wait for `getStatus().state === "ready"` before scripting it.

Example in the normal editor's console (or in `page.evaluate`):

```js
const editor = window.editor;
await editor.ready();
const original = editor.getCamera();
editor.setCamera({
  position: [1, 1, 5],
  target: [0, 0, 0],
  fov: 42,
  zoom: 1,
  near: 0.01,
  far: 100,
});
const frame = await editor.waitForFrame();
const image = await editor.capture();
console.log(frame.renderer, image.pixelWidth, image.pixelHeight, image.png);
editor.setCamera(original);
```

## Canvas picking and selection

```js
const editor = window.editor;
await editor.ready();
const hit = editor.pick({ x: 360, y: 210 });
if (hit?.kind === "selectable") editor.selectAt({ x: 360, y: 210 });
editor.clearSelection();
```

- Coordinates are canvas-local CSS pixels from the top left. Use the actual canvas bounds to convert a browser `clientX`/`clientY`; do not multiply by DPR. For a point located in a capture, map the PNG pixel fraction back to the source CSS width and height. Wait for a new frame after changing camera pose before picking on the displayed view.
- `pick()` reads the same layer-aware, nearest-hit result as a canvas tap. `{ kind: "selectable", id }` identifies a rendered placement or the `trajectory` selection; `{ kind: "clickable", id }` identifies a canvas anchor collider (`anchor:<id>`). It does not update hover, select, or insert a chat reference. A miss, a non-interactive occluder, a point outside the canvas, or a DOM overlay covering the point returns `null`. Picking does not look through a DOM marker, panel, or toolbar.
- `selectAt()` runs a new pick and invokes the ordinary tap action. Objects and trajectory can be selected by guests; activating an anchor collider requires the current editor session and only inserts a reference into the chat draft. It does not select, move or change the anchor. Tapping the canvas background clears selection; out-of-bounds or covered points do nothing. `clearSelection()` clears the current canvas target without tapping or otherwise resetting the tool. There is no selection-by-ID path. No method sends chat or writes the scene.
- Use these methods after the first frame in **Orbit** with playback stopped and no active tool or comment panel/sheet. They reject rather than dismissing a draft or superseding a tool. Existing DOM marker and composer controls remain independent of canvas selection.

## Coordinate-based comment draft

```js
const editor = window.editor;
await editor.ready();
const draft = editor.openCommentDraft({
  position: [0, 0.5, 0],
  // Optional: a current scene placement ID from this project, not a Library ID.
  sceneObjectId: placementId,
  text: "Review this spot", // Optional, editable prefill.
});
```

After the composer is visible, either click **Send comment** there or explicitly submit the same draft:

```js
await draft.submit();
```

Use a known world coordinate; this method does not cast a ray or require the point to be on the object. Omit `sceneObjectId` for a free pin. If supplied, it must be an existing geometry placement in this project's loaded scene-object list. Foreign, light and skybox IDs are rejected; the backend still validates the association on submit. The editor must be in Orbit with playback stopped, with no other comment open, and not in a competing tool. The method opens the existing desktop composer or mobile point sheet. On desktop a coordinate draft does not arm the modifier-only pointer tool.

Opening never writes. Both **Send comment** and `draft.submit()` send the current text and any existing annotation through the mounted composer's normal validation, `If-Match`, authorization and client message ID/recovery handling. `submit()` takes no payload, resolves on confirmed save and cannot send a different draft or an existing thread. Wait for the composer to mount before calling it. Close/Escape discards an unsent draft; replacement, project switch, renderer loss, or entering scene review invalidates both the retained draft handle and Send on that exact browser-opened draft. For a conflict or ambiguous response, inspect the composer and use its normal recovery controls rather than opening a replacement and resending blindly.

Changing the signed-in editor discards the browser-opened draft and its local recovery text. Signing back in as the original editor does not reactivate that draft. This does not undo a request that already reached the server.

If the save was not confirmed and the original draft is no longer active, check the thread to see whether it saved. **Continue with a new comment** releases that attempt without sending it again. A copy of the original text stays available in the same editor session and project until dismissed or the editor view is left; it is not an unsent comment or a persistent draft.

## Placement and transform drafts

```js
const editor = window.editor;
await editor.ready();
const placement = editor.beginPlacement(libraryAssetId);
await editor.waitForFrame(); // Let the active placement tool mount its pickable surfaces.
placement.move({ x: 360, y: 210 });
await editor.waitForFrame(); // Review the displayed preview before confirming.
const placed = await placement.confirm();

const hit = editor.selectAt({ x: 360, y: 210 });
if (hit?.kind === "selectable" && hit.id === placed.id) {
  const draft = editor.beginTransform(hit.id);
  draft.preview({
    position: [1, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [2, 1, 1],
  });
  await editor.waitForFrame();
  draft.cancel(); // Or explicitly: await draft.commit();
}
```

- Start from the live **Orbit** viewport with stopped playback, no competing tool or comment, and a signed-in editor session. Only one scene draft may be active. A draft belongs to the project, renderer connection, editor principal and tool that opened it. Changing project, disconnecting the renderer, losing editor capability, switching tools or changing the transform selection revokes the draft. Guests and the separate agent viewer cannot start one.
- `beginPlacement()` takes a ready GLB, PLY or SOG Library **asset ID** from the editor's loaded catalogue. `move()` takes canvas-local CSS pixels and returns the hit position and normal; outside or covered points reject. It uses the same scene/grid raycast and origin fallback as a native placement, including the asset's configured offset, rotation and scale when rendering the preview. The persisted position uses the native four-decimal rounding. Pointer taps don't confirm a browser draft. Use `confirm()` after at least one move, or `cancel()` to discard without creating a placement.
- `beginTransform()` takes the currently selected, visible, loaded geometry **placement ID** (not a Library ID). `preview()` accepts partial local-to-parent transform fields: `position: [x,y,z]`, `quaternion: [x,y,z,w]` (normalized), and positive `scale: [x,y,z]`. Root objects are world-relative. Descendants follow the existing hierarchy composition. The native gizmo still exposes move/rotate; the browser draft also uses the transform owner's supported scale field. `cancel()` restores the live transform; it is local undo, not a compensating write or project-history restore.
- `confirm()` and `commit()` take no replacement payload. They save the reviewed preview with the project revision captured at draft start. The owner rechecks capability, selection/tool and revision at dispatch; the backend still enforces the browser session and `If-Match`. A conflict discards the draft and refreshes the normal project data without retrying the write. A successful call returns a `SceneObject` only after a fresh server read finds that exact project, placement and reviewed transform. Revocation hides the preview, but does not roll back an already accepted write. If the connection drops or the tool changes after dispatch, or the result was superseded before readback, inspect live state before trying again: a rejected result does not necessarily mean the server did not commit.

## Anchor placement from a saved surface comment

This revision's native anchor placement lifts an existing saved comment. To start from a surface, use the normal desktop Ctrl/Cmd-click or mobile point hold: the renderer picks the surface, and the ordinary composer previews the hit and sends only on **Send comment**. Alternatively, open a known-coordinate draft as above and explicitly send it. Close the composer/thread before starting the anchor preview. There is no direct bare-surface-to-anchor tool on this revision.

```js
const editor = window.editor;
await editor.ready();
const draft = editor.beginAnchorPlacement(savedCommentId);
const preview = draft.previewHeight(1.25);
await editor.waitForFrame(); // Inspect the raised glyph before confirming.
console.log(preview.surfacePosition, preview.position, preview.lift);
const anchor = await draft.confirm(); // Or draft.cancel() to keep the comment.
```

- Start from the live, idle **Orbit** view with playback stopped and an authorized editor session. Pass a saved comment marker ID in the current project, not an anchor, a Library ID, or an unsent draft. The preview uses that marker's unchanged world-space `surfacePosition` and the existing conversion glyph. `lift` is a finite positive world-Y distance, not absolute Y, a pixel delta, or a displacement along the surface normal. For a known-coordinate comment the base is that coordinate; this method does not cast another ray or move the base.
- There is no project write from begin, preview, pointer input or cancel. `confirm()` takes no replacement payload. It uses the mounted marker owner's ordinary raise operation and the reviewed `If-Match`; the server preserves the marker ID, supplies the label and archives the comment thread. It returns an anchor only after fresh scoped readback of the reviewed base and lift. A conflict discards the preview and refreshes the normal lists without retrying. If a request may already have reached the server, inspect live state before retrying.
- Tool replacement, leaving Orbit, playback, a change of editor identity/capability, project change or graphics loss revokes the draft. Existing pointer drag/release for marker conversion, DOM anchor click/keyboard activation and the comment composer retain their ordinary behavior.

## Remaining canvas actions

| Existing interaction                                                                                                                        | UI owner / implementation seam                                                                                                                                               | Checkpoint                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orbit, pan, dolly; initial asset fit; timeline/comment projection offsets                                                                   | `camera-view/scene/scene.tsx`, `camera-view/scene/camera-view-offset.tsx`, host `frame-surface.ts`                                                                           | Orbit pose and lens exposed; no gesture emulation, fit command or projection override.                                                                                                                                              |
| Trajectory camera, scrub, play/pause, camera aim, speed and depth-of-field keys, LiDAR track                                                | `camera-view/scene/trajectory-camera-control.tsx`, `scene-runtime/viewport/trajectory-pose-provider.tsx`, playback and timeline feature slots                                | Can view/capture active rendered frames; no timeline, mode or trajectory writes/controls.                                                                                                                                           |
| Hover and CSS-position pick; choose object or trajectory; activate an anchor as a chat reference; clear via background/Escape               | `scene-runtime/interaction/scene-hover.tsx` and `scene-select.tsx`, host `scene-select-effect.tsx` and `use-clear-scene-selection-on-escape.ts`                              | Pick, select/activate and clear exposed; no hover mutation or DOM-marker action.                                                                                                                                                    |
| Move/rotate selected object; hierarchy, scale, visibility, reorder/reparent, delete                                                         | `scene-models/scene/cloud-scene-object.tsx`, `scene-models/ui/transform-toolbar.tsx`, `actions/mutations/scene-models/use-scene-object-transform.ts`, Scene objects controls | Position, quaternion and scale draft/commit exposed. No hierarchy, visibility or deletion commands.                                                                                                                                 |
| Choose a GLB/Gaussian asset and place on a surface/grid; move placement preview; cancel or confirm                                          | `scene-models/commands/add-*-command.tsx`, `scene-models/scene/use-cloud-placement-{interaction,raycast}.ts`                                                                 | Browser draft uses the existing renderer and picker; only explicit confirmation persists.                                                                                                                                           |
| Surface comment via desktop modifier or mobile hold; saved pin selection, edit/reply, screenshot annotation, delete; move or convert marker | `anchors/desktop/use-desktop-comment-placement.ts`, `anchors/mobile/use-mobile-point-gesture.ts`, composer and `anchors/scene/use-marker-drag.ts`                            | Known-world-coordinate draft and its explicit composer Send exposed; other actions stay native.                                                                                                                                     |
| Raise a saved comment into an anchor; collapse an anchor back to a comment; delete an anchor; activate anchor references                    | `anchors/scene/scene.tsx`, `anchors/scene/anchor-placement-owner.tsx`, `anchors/scene/use-marker-drag.ts`, anchor context menu and actions                                   | Reviewed raise exposed; collapse and deletion remain native-only. Activation is via DOM or canvas selection. Direct anchor creation, label editing, free move and standalone resize are not mounted UI operations on this revision. |

## Disposable browser test

With the repository's normal frontend and backend dependencies installed and Chromium available:

```sh
PYTHONPATH=integration/tests CP_TEST_EDITOR_WINDOW=1 \
  backend/.venv/bin/python -m pytest -p conftest -c integration/pyproject.toml \
  frontend/scripts/test_editor_window.py -s
```

Set `CP_EDITOR_VERIFY_WEBGPU=1` to also verify WebGPU camera/capture on the same disposable scene, `CP_EDITOR_RENDERER=webgpu` to run the full workflow on WebGPU, or `CP_EDITOR_CHROMIUM_PATH` to select an installed Chromium binary. Run the tests sequentially. The harness launches loopback Next and a temporary backend database; it checks a red cube at independently projected positions, pose round-trip/reset, canvas selection and reference drafting, an unbound comment draft, cross-project placement rejection, no project mutations before composer Send, server readback, guest denial, and old-handle revocation after client navigation. See [separate verification notes](editor-window-verification.md) for what has actually completed on each checkpoint.

Earlier camera checkpoint observations used Chromium with SwiftShader. The WebGL cube moved from PNG centroid `(370.50, 328.50)` to `(148.72, 328.50)` after the second pose; the WebGPU PNG centroid was `(520.50, 328.50)` versus the projected `(521.00, 329.00)`. One desktop Send persisted a comment at `[0, 0, 0.5]` bound to the fixture placement, and touch emulation opened and discarded the mobile draft sheet. These partial observations do not establish a passing full browser run.

## Recording the project viewport

On the regular project page, wait until `window.setProjectRecordingMode` is
available, then call `window.setProjectRecordingMode(true)`. Enabling throws while
the canvas is loading or the selected renderer is unavailable. Wait for
`[data-project-recording] canvas` to fill the browser viewport before recording.
Use a browser viewport recording so the resulting frames include projected scene
labels and measurement badges. The existing `window.editor` camera controls
remain available under their usual conditions.

Call `window.setProjectRecordingMode(false)` to return to the editor. The
mounted renderer and camera stay in place. Navigating away ends the mode.
