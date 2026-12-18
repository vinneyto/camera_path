# Agent viewer

Open `/projects/<projectId>/agent-viewer` in the agent's own browser session.
This explicit, read-only route uses the regular project scene-objects endpoint and
the same scene models, lights, panorama, and WebGL/Spark renderer as the editor.
It does not mount editor controls, comment markers, chat, or timelines, and
does not expose project editing, arbitrary asset URLs or credentials.

The viewer loads one scene-object snapshot on entry. The snapshot revision is the
ETag on that exact response (not a later project revision). Reload the route to
inspect a newer revision. Existing access rules and normal browser authentication
apply; the viewer does not grant any additional access. Current projects' public
read behavior is unchanged. For example, an authorized agent may use its own
browser session, not a user's open editor tab.

## JavaScript contract

Only this route installs `window.scene`. The typed interface is
`apps/host/src/ui/agent-viewer/agent-viewer-api.ts`. Supported renderer: `webgl`
(default), using the existing Spark/Three backend. Other renderer requests
(e.g. `?renderer=webgpu`) fail explicitly. WebGPU camera metadata is supported:
the viewer converts its clip depth from [0,1] to [-1,1] while preserving x/y.
The static viewer drives Spark's full resident splat sort explicitly; very large
assets may require more memory than the interactive LOD viewer.

```js
await page.goto(origin + "/projects/" + projectId + "/agent-viewer");
await page.waitForFunction(() => window.scene !== undefined);

// A CommentAnnotation or CommentSceneView from the authenticated thread read:
const result = await page.evaluate(async (saved) => {
  if (saved) {
    window.scene.setViewport({
      cssWidth: saved.css_width,
      cssHeight: saved.css_height,
      rasterWidth: saved.raster_width,
      rasterHeight: saved.raster_height,
    });
    window.scene.setCamera({
      projection: saved.projection_matrix,
      view: saved.view_matrix,
      ndcDepth: saved.ndc_depth,
    });
  }
  await window.scene.ready();
  return await window.scene.capture();
}, savedView ?? null);
// result.png is a data:image/png;base64 URL; save it outside Camera Path.
// result.revision, result.renderer, result.sceneView describe the rendered frame.
```

Without a saved view, the default camera frames the union of visible model
bounds. The default viewport is the browser's CSS dimensions at DPR 1.
`setViewport` allows exact CSS and buffer dimensions (including those of a
downscaled annotation); CSS sides must be positive and at most 8192; raster
sides must be positive integers at most 4096 and total area at most 12M.
The provided matrices must be finite invertible column-major matrices.
Invalid input throws; it is not silently replaced with a default camera.

`getStatus()` returns the loading/ready/error state, active renderer, loaded
revision and error message. `ready()` and `waitForFrame()` wait for the required
visible models and panorama, then render with the requested camera/viewport.
`capture()` renders and copies the canvas PNG after sorting completes. The
methods return the actual rendered-frame metadata, not just DOM readiness.
Commands are serial; changing camera or viewport supersedes outstanding frame
requests. Each request has a 60-second readiness/render deadline. Required
resource errors, renderer failures and timeouts reject with a clear error;
reload to retry a failed snapshot.

Camera/viewport settings are transient to this page. No upload, Library entry,
project mutation or saved camera change is produced. This is the **current
scene** rendered from a saved viewpoint, not historical geometry, a screenshot
archive or a guarantee of matching the original theme/LOD pixel-for-pixel.

## Browser verification

The frontend workflow installs Chromium and runs
`frontend/scripts/test_agent_viewer.py` with `CP_TEST_AGENT_VIEWER=1` using the
shared real HTTP fixture from `integration/tests`.
It opens the real backend and Next.js frontend and measures a known landmark
in PNGs with off-axis WebGL and saved WebGPU projections, verifies revision and
Library invariance, checks errors and checks that the normal editor has no API.
