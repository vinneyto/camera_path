// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { Matrix4 } from "three";
import { ViewerSession } from "./viewer-session";
import type { ViewerFrame } from "./agent-viewer-api";

const identity = new Matrix4().toArray();
const camera = {
  view: identity,
  projection: identity,
  ndcDepth: "minus_one_to_one" as const,
};
const viewport = {
  cssWidth: 320,
  cssHeight: 200,
  rasterWidth: 640,
  rasterHeight: 400,
};
const frame: ViewerFrame = {
  renderer: "webgl",
  revision: 12,
  sceneView: {
    version: 1,
    css_width: 320,
    css_height: 200,
    raster_width: 640,
    raster_height: 400,
    view_matrix: identity,
    projection_matrix: identity,
    ndc_depth: "minus_one_to_one",
  },
};

it("waits for manifest, visible assets, and the renderer; serializes explicit frame requests", async () => {
  const session = new ViewerSession();
  session.setCamera(camera);
  session.setViewport(viewport);
  const render = vi.fn(async () => ({
    ...frame,
    png: "data:image/png;base64,test",
  }));
  session.connect(render);
  session.setRevision(12);
  session.expectAssets(["mesh", "skybox"]);
  const pending = session.capture();
  session.assetReady("mesh");
  expect(render).not.toHaveBeenCalled();
  expect(session.getStatus().state).toBe("loading");
  session.assetReady("skybox");
  expect(await pending).toEqual({
    ...frame,
    png: "data:image/png;base64,test",
  });
  expect(render).toHaveBeenCalledWith({ camera, viewport, capture: true });
  expect(session.getStatus()).toEqual({
    state: "ready",
    renderer: "webgl",
    revision: 12,
    error: null,
  });
});

it("does not render a failed asset or a superseded request", async () => {
  const session = new ViewerSession();
  session.setViewport(viewport);
  const render = vi.fn(async () => ({ ...frame, png: "" }));
  session.connect(render);
  session.setRevision(12);
  session.expectAssets(["missing"]);
  const first = session.waitForFrame();
  session.setCamera(camera);
  await expect(first).rejects.toThrow("superseded");
  const second = session.waitForFrame();
  session.assetError("missing", new Error("Download failed"));
  await expect(second).rejects.toThrow("Asset missing: Download failed");
  expect(render).not.toHaveBeenCalled();
  expect(session.getStatus().state).toBe("error");
});
