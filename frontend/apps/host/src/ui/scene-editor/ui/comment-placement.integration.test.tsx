// @vitest-environment happy-dom
import { EditorTestHost } from "@host/testing/editor-host";
import { useDesktopCommentPlacement } from "@camera-path/feature-anchors/desktop/use-desktop-comment-placement";
import { getAnchorToolModifier } from "@camera-path/feature-anchors/lib/get-anchor-tool-modifier";
import { useMobilePointGesture } from "@camera-path/feature-anchors/mobile/use-mobile-point-gesture";
import { useCommentPlacementShortcut } from "@camera-path/feature-anchors/model/use-comment-placement-shortcut";
import { SceneGrid } from "@camera-path/feature-scene-grid/scene/scene-grid";
import { SceneClouds } from "@camera-path/feature-scene-models/scene/scene-clouds";
import {
  configureInteractiveRaycasterLayers,
  createRenderPipelineEvents,
} from "@camera-path/render-pipeline";
import { MOBILE_LONG_PRESS_MS } from "@camera-path/scene-runtime/interaction/constants";
import { downloadSceneFile } from "@camera-path/scene-runtime/surface/model/download-scene-file";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useSurfaceEvents } from "@camera-path/scene-runtime/viewport/use-surface-events";
import { useEditorTool } from "@camera-path/store";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { SceneObject } from "@camera-path/types/api";
import { advance, createRoot, extend } from "@react-three/fiber";
import { act, useLayoutEffect } from "react";
import {
  GridHelper,
  Group,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  RingGeometry,
  Scene,
  Vector2,
  Vector3,
  type WebGLRenderer,
} from "three";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@camera-path/scene-runtime/viewport/viewport-provider", async () => {
  const { SceneEvents } =
    await import("@camera-path/scene-runtime/viewport/scene-events");
  const { ViewportFrameCapture } =
    await import("@camera-path/scene-runtime/viewport/viewport-frame-capture");
  const events = new SceneEvents();
  const frameCapture = new ViewportFrameCapture();
  return { useViewportServices: () => ({ events, frameCapture }) };
});
vi.mock("@camera-path/scene-runtime/surface/model/download-scene-file");

// A real single-triangle GLB; its child extras must not supply the instance ID.
function terrainGlb() {
  const positions = new Float32Array([-2, 0, -2, 0, 0, 2, 2, 0, -2]);
  const source = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        mesh: 0,
        name: "terrain-triangle",
        extras: { sceneObjectID: "asset-extra" },
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: positions.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-2, 0, -2],
        max: [2, 0, 2],
      },
    ],
  });
  const json = new TextEncoder().encode(
    source.padEnd(Math.ceil(source.length / 4) * 4),
  );
  const file = new ArrayBuffer(28 + json.byteLength + positions.byteLength);
  const view = new DataView(file);
  [0x46546c67, 2, file.byteLength, json.byteLength, 0x4e4f534a].forEach(
    (value, i) => view.setUint32(i * 4, value, true),
  );
  new Uint8Array(file, 20, json.byteLength).set(json);
  view.setUint32(20 + json.byteLength, positions.byteLength, true);
  view.setUint32(24 + json.byteLength, 0x004e4942, true);
  new Float32Array(file, 28 + json.byteLength).set(positions);
  return file;
}

const terrain: SceneObject = {
  id: "terrain-instance",
  name: "Terrain",
  sort_order: 0,
  parent_id: null,
  library_asset_file_id: "terrain-file",
  project_id: "project",
  library_asset_id: "terrain-asset",
  download_url: "/terrain.glb",
  format: "glb",
  position: [0, -1, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  visible: true,
};
const cube: SceneObject = {
  ...terrain,
  id: "cube-instance",
  name: "Cube",
  sort_order: 1,
  download_url: null,
  primitive: '{"type":"cube"}',
  position: [0, -2, 0],
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["touch", "mouse"] as const)(
  "places a %s comment on saved models and grid without clicking through a preview",
  async (pointerType) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(downloadSceneFile).mockResolvedValue(terrainGlb());
    extend({
      GridHelper,
      Group,
      LineBasicMaterial,
      Mesh,
      MeshBasicMaterial,
      PlaneGeometry,
      RingGeometry,
    });
    const mobile = pointerType === "touch";
    const canvas = document.body.appendChild(document.createElement("canvas"));
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    const scene = new Scene();
    const camera = new PerspectiveCamera(45, 1, 0.1, 100);
    camera.position.set(0, 5, 0.2);
    camera.lookAt(0, -1, 0);
    camera.updateMatrixWorld(true);
    const root = createRoot(canvas);
    await root.configure({
      scene,
      camera,
      events: createRenderPipelineEvents,
      onCreated: ({ raycaster }) =>
        configureInteractiveRaycasterLayers(raycaster),
      frameloop: "never",
      size: { width: 100, height: 100, top: 0, left: 0 },
      gl: {
        render: vi.fn(),
        setSize: vi.fn(),
        setPixelRatio: vi.fn(),
        domElement: canvas,
      } as unknown as WebGLRenderer,
    });
    const selectDesktop = vi.fn();
    const selectMobile = vi.fn();
    const move = vi.fn();
    const onReady = vi.fn();
    const onError = vi.fn();
    let retireSurfaceHits: () => void;
    function PlacementScene({
      clouds,
      previewId,
    }: {
      clouds: SceneObject[];
      previewId?: string;
    }) {
      useCommentPlacementShortcut(canvas);
      const store = useEditorStoreApi();
      useLayoutEffect(() => {
        retireSurfaceHits = () => {
          store.setState((state) => ({
            heldCommentAfter: { objects: [] },
            commentSurfaceEpoch: state.commentSurfaceEpoch + 1,
          }));
          store.setState({ heldCommentAfter: null });
        };
      }, [store]);
      const { activeTool } = useEditorTool();
      const desktopPlacement = !mobile && activeTool === "comment";
      useDesktopCommentPlacement(desktopPlacement, selectDesktop);
      useMobilePointGesture(mobile, true, selectMobile);
      useSceneEvent("surfacePointerMove", ({ hit }) => move(hit));
      const events = useSurfaceEvents();
      return (
        <>
          <SceneGrid
            dark={false}
            interactive={mobile || desktopPlacement}
            placementEvents={events}
          />
          <SceneClouds
            clouds={clouds}
            canonicalGeometry={(id) => id !== previewId}
            occludeCommentPlacement={mobile || desktopPlacement}
            preview={null}
            placed={null}
            resourceKeyForCloud={() => undefined}
            interactive={mobile || desktopPlacement}
            surfaceEvents={
              mobile
                ? { onSurfacePointerDown: events.onSurfacePointerDown }
                : events
            }
            onReady={onReady}
            onLoading={() => undefined}
            onError={onError}
          />
        </>
      );
    }
    async function render(clouds: SceneObject[], previewId?: string) {
      await act(async () => {
        root.render(
          <EditorTestHost>
            <PlacementScene clouds={clouds} previewId={previewId} />
          </EditorTestHost>,
        );
      });
      scene.updateMatrixWorld(true);
    }
    function pointer(type: string, modifier = true) {
      const event = new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerType,
        pointerId: 1,
        button: 0,
        buttons: type === "pointerdown" ? 1 : 0,
        clientX: 50,
        clientY: 50,
        ctrlKey: !mobile && modifier,
        metaKey: !mobile && modifier,
      });
      Object.defineProperties(event, {
        offsetX: { value: 50 },
        offsetY: { value: 50 },
      });
      return act(async () => canvas.dispatchEvent(event));
    }
    async function place(id: string | null, point: Vector3) {
      const normal = [0, 1, 0];
      await pointer("pointerdown");
      if (mobile) {
        await act(async () => vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS));
        expect(selectMobile).toHaveBeenCalledExactlyOnceWith({
          kind: "surface",
          modelId: id,
          hit: { position: point.toArray(), normal },
        });
        selectMobile.mockClear();
      }
      await pointer("pointerup");
      if (!mobile) {
        expect(selectDesktop).toHaveBeenCalledExactlyOnceWith({
          kind: "surface",
          hit: { sceneObjectId: id, position: point.toArray(), normal },
        });
        selectDesktop.mockClear();
      }
    }
    async function placeAcrossHold() {
      await pointer("pointerdown");
      await act(async () => {
        retireSurfaceHits();
        if (mobile) vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      });
      await pointer("pointerup");
      expect(selectMobile).not.toHaveBeenCalled();
      expect(selectDesktop).not.toHaveBeenCalled();
    }
    function physicalHits() {
      const ray = new Raycaster();
      configureInteractiveRaycasterLayers(ray);
      ray.setFromCamera(new Vector2(), camera);
      return ray.intersectObjects(scene.children, true);
    }
    try {
      await render([cube, terrain]);
      await vi.waitFor(() =>
        expect(onReady).toHaveBeenCalledWith(terrain.id, expect.anything()),
      );
      expect(onError).not.toHaveBeenCalled();
      if (mobile) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      if (!mobile) {
        // Arm with the pointer already over the overlap, without a new physical move.
        await pointer("pointermove", false);
        const key = getAnchorToolModifier({
          ctrlKey: false,
          metaKey: false,
        }).key;
        await act(async () =>
          window.dispatchEvent(new KeyboardEvent("keydown", { key })),
        );
      }
      const hits = physicalHits();
      const grid = hits[0];
      const glb = hits.find((hit) => hit.object.name === "terrain-triangle")!;
      expect(grid.point.y).toBeCloseTo(0);
      expect(glb.point.y).toBeCloseTo(-1);
      expect(glb.distance).toBeGreaterThan(grid.distance);
      if (!mobile) {
        await act(async () => advance(performance.now()));
        expect.soft(move).toHaveBeenCalledExactlyOnceWith({
          sceneObjectId: terrain.id,
          position: glb.point.toArray(),
          normal: [0, 1, 0],
        });
      }
      // Exercise the held transition against the native GLB ray before the grid path.
      await placeAcrossHold();
      await place(terrain.id, glb.point);
      // The grid is not an escape hatch around a preview, even when the grid
      // itself is closer than both the preview and the saved model.
      for (const y of [-0.25, -0.75]) {
        await render([{ ...cube, position: [0, y, 0] }, terrain], cube.id);
        const [front] = physicalHits();
        expect(front.point.y).toBeCloseTo(Math.max(y + 0.5, 0));
        await pointer("pointerdown");
        if (mobile)
          await act(async () => vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS));
        await pointer("pointerup");
        expect(selectMobile).not.toHaveBeenCalled();
        expect(selectDesktop).not.toHaveBeenCalled();
      }
      // Ineligible objects behind the saved hit, or hidden, must not occlude.
      await render([cube, terrain], cube.id);
      await place(terrain.id, glb.point);
      await render([{ ...cube, visible: false }, terrain], cube.id);
      await place(terrain.id, glb.point);
      await render([cube, { ...terrain, visible: false }]);
      const primitive = physicalHits().find(
        (hit) => hit.object.name === cube.id,
      )!;
      expect(primitive.point.y).toBeCloseTo(-1.5);
      await place(cube.id, primitive.point);
      await render([
        { ...cube, visible: false },
        { ...terrain, visible: false },
      ]);
      await placeAcrossHold();
      await place(null, grid.point);
    } finally {
      vi.useRealTimers();
      await act(async () => root.unmount());
      canvas.remove();
    }
  },
);
