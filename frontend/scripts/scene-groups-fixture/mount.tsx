import { createRoot } from "react-dom/client";
import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { Vector3, type PointLight } from "three";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getListSceneObjectsQueryKey } from "@camera-path/api/client/generated/client";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { useEditorActions } from "@camera-path/actions";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import { stopOrbitControlsInertia } from "@camera-path/feature-camera-view/lib/stop-orbit-controls-inertia";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneObjectsPanel } from "@camera-path/feature-scene-models/ui/scene-objects-panel";
import { SceneObjectLifecycleEffect } from "@camera-path/feature-scene-models/model/scene-object-lifecycle-effect";
import {
  GROUP_FOCUS_OUTSIDE_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { SELECTION_OUTLINE_MASK_LAYER } from "../../packages/render-pipeline/src/selection-outline-constants";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { SlotProvider } from "@camera-path/slots";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import type { SceneObject } from "@camera-path/types/api";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { useClearSceneSelectionOnEscape } from "@host/ui/project-workspace/ui/use-clear-scene-selection-on-escape";
import { SceneViewport } from "@host/ui/scene-editor/ui/scene-viewport";
import { SceneWebGpuViewport } from "@host/ui/scene-editor/ui/scene-webgpu-viewport";
import type { OrbitControls } from "three-stdlib";

const projectId = "scene-groups-fixture";
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
const base: SceneObject = {
  id: "",
  project_id: projectId,
  name: "",
  parent_id: null,
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  sort_order: 0,
  visible: true,
  format: null,
  download_url: null,
  library_asset_id: null,
  library_asset_file_id: null,
  primitive: '{"type":"cube","color":"#ce4841"}',
};
const rows: SceneObject[] = [
  { ...base, id: "outer", name: "Outer group", group: true, primitive: null },
  {
    ...base,
    id: "inner",
    name: "Inner group",
    group: true,
    primitive: null,
    parent_id: "outer",
    position: [0.8, 0.6, 0],
  },
  {
    ...base,
    id: "part-a",
    name: "Sheared GLB A",
    parent_id: "outer",
    position: [-1.4, 0.3, 0],
    local_matrix: [
      0.9, 0.28, 0, 0, 0.4, 0.85, 0, 0, 0, 0, 1, 0, -1.4, 0.3, 0, 1,
    ],
    format: "glb",
    primitive: null,
    download_url: "/part-a.glb",
    library_asset_id: "asset",
    library_asset_file_id: "part-a",
  },
  {
    ...base,
    id: "part-b",
    name: "GLB B",
    parent_id: "inner",
    position: [0.4, -0.5, 0],
    format: "glb",
    primitive: null,
    download_url: "/part-b.glb",
    library_asset_id: "asset",
    library_asset_file_id: "part-b",
  },
  { ...base, id: "near", name: "Outside near", position: [-3.1, 0.4, 2] },
  { ...base, id: "far", name: "Outside far", position: [3.1, 0.4, -2] },
  {
    ...base,
    id: "light",
    name: "Ambient",
    primitive: null,
    light: { type: "ambient", color: "#ffffff", intensity: 1.7 },
  },
  {
    ...base,
    id: "point",
    name: "Grouped point",
    primitive: null,
    parent_id: "outer",
    position: [0, 1.4, 1],
    light: {
      type: "point",
      color: "#ffffff",
      intensity: 0,
      cast_shadow: false,
    },
  },
];
const headers = new Headers({ ETag: '"7"' });
const params = new URLSearchParams(location.search);
const framing = params.get("autoframe");
if (framing === "passive" || framing === "interactive") {
  rows.find(({ id }) => id === "part-b")!.download_url =
    `/framing-${framing}.glb`;
}
if (params.has("exploded")) {
  rows.find(({ id }) => id === "inner")!.local_matrix = [
    1.08, 0.18, 0.05, 0, 0.24, 0.92, 0, 0, 0, 0.1, 0.8, 0, 0.8, 0.6, 0, 1,
  ];
  rows.push({
    ...base,
    id: "part-c",
    name: "Inner blue cube",
    parent_id: "inner",
    position: [0.05, 1.15, 0.22],
    scale: [0.65, 0.65, 0.65],
    primitive: '{"type":"cube","color":"#55a5db"}',
  });
}
if (params.has("splats"))
  rows.push({
    ...base,
    id: "splat",
    name: "Outside splat",
    position: [0, -2, 0],
    format: "ply",
    primitive: null,
    download_url: "/outside.ply",
    library_asset_id: "asset",
    library_asset_file_id: "splat",
  });
rows.forEach((row, i) => {
  row.sort_order = i;
});
client.setQueryData(getListSceneObjectsQueryKey(projectId), {
  status: 200,
  headers,
  data: rows,
});
rememberProjectRevision(projectId, 7);

function Probe() {
  const { scene, camera, gl, controls } = useThree();
  const backend = useOptionalRenderPipeline()?.renderer.backend;
  const store = useEditorStoreApi();
  const { setActiveTool } = useEditorActions();
  const { canvasSelection, events, orbitCamera } = useViewportServices();
  const { surfaceBounds, setOrbitTarget } = useSceneServices();
  useLayoutEffect(() => {
    function screen(point: Vector3) {
      const rect = gl.domElement.getBoundingClientRect();
      point.project(camera);
      return {
        x: ((point.x + 1) * rect.width) / 2,
        y: ((1 - point.y) * rect.height) / 2,
      };
    }
    function state() {
      const ids: Record<
        string,
        {
          uuid: string;
          selectedAs?: string;
          matrix: number[];
          masked: boolean;
          fogged: boolean;
          point: { x: number; y: number };
        }
      > = {};
      const widgets: string[] = [];
      let rings = 0;
      scene.updateMatrixWorld(true);
      camera.updateWorldMatrix(true, false);
      scene.traverse((object) => {
        if (object.name.startsWith("widget:")) {
          widgets.push(object.name.slice(7));
          return;
        }
        if (object.name === "cloud-loading-ring") rings++;
        const id = object.userData.sceneObjectID;
        if (!id) return;
        const mesh =
          object.getObjectsByProperty("isMesh", true)[0] ??
          (id === "splat" ? object.getObjectByName(id) : undefined);
        if (!mesh) return;
        ids[id] = {
          uuid: mesh.uuid,
          selectedAs: object.userData.sceneSelectionId,
          matrix: [...object.matrixWorld.elements],
          masked: mesh.layers.isEnabled(SELECTION_OUTLINE_MASK_LAYER),
          fogged: mesh.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER),
          point: screen(
            new Vector3().setFromMatrixPosition(object.matrixWorld),
          ),
        };
      });
      const point = scene.getObjectByName("Grouped point") as
        PointLight | undefined;
      return {
        ids,
        widgets,
        rings,
        camera: [...camera.matrixWorld.elements],
        cameraProjection: camera.projectionMatrix.toArray(),
        cameraTarget: (controls as OrbitControls | null)?.target.toArray(),
        manualCamera: orbitCamera.manuallyPositioned,
        orbitEnabled: (controls as OrbitControls | null)?.enabled ?? false,
        bounds: surfaceBounds,
        pointLight: point && {
          intensity: point.intensity,
          castShadow: point.castShadow,
          position: point.getWorldPosition(new Vector3()).toArray(),
          shadowProjection: point.shadow.camera.projectionMatrix.toArray(),
        },
        backend: backend
          ? "isWebGPUBackend" in backend && backend.isWebGPUBackend
            ? "webgpu"
            : "fallback"
          : "webgl",
        interaction: store.getState().sceneInteraction,
      };
    }
    Object.assign(window, {
      groupFixture: {
        state,
        rows,
        setActiveTool,
        setPointIntensity(intensity: number | null) {
          client.setQueryData(getListSceneObjectsQueryKey(projectId), {
            status: 200,
            headers,
            data: rows.map((row) =>
              row.id !== "point" || intensity === null
                ? row
                : {
                    ...row,
                    position: [-2, 0.8, 3.8],
                    light: {
                      type: "point",
                      color: "#ffffff",
                      intensity,
                      cast_shadow: true,
                    },
                  },
            ),
          });
        },
        refreshSession: () =>
          client.refetchQueries({
            queryKey: editorSessionQueryKey,
            exact: true,
          }),
        pick: (point: { x: number; y: number }) =>
          canvasSelection.current?.pick(point),
        planePoint(center: [number, number, number], x = 0, y = 0) {
          const axes = camera.matrixWorld;
          return screen(
            new Vector3(...center)
              .addScaledVector(new Vector3().setFromMatrixColumn(axes, 0), x)
              .addScaledVector(new Vector3().setFromMatrixColumn(axes, 1), y),
          );
        },
        frame(oblique = false) {
          const target = oblique ? new Vector3(-0.2, 0.35, 0) : new Vector3();
          const orbit = controls as OrbitControls | null;
          if (orbit) stopOrbitControlsInertia(orbit);
          if (oblique) camera.position.set(4.5, 3.2, 11);
          else camera.position.set(0, 0, 10);
          camera.lookAt(target);
          camera.updateWorldMatrix(true, false);
          if (orbit) {
            orbit.target.copy(target);
            orbit.update();
            setOrbitTarget(target.toArray());
          }
        },
      },
    });
  }, [
    scene,
    camera,
    gl,
    controls,
    backend,
    store,
    canvasSelection,
    orbitCamera,
    surfaceBounds,
    setActiveTool,
    setOrbitTarget,
  ]);
  useLayoutEffect(() => {
    if (!params.has("exploded")) return;
    const canvas = gl.domElement;
    const surface = canvas.closest("[data-scene-input-surface]")!;
    const inputs = { orbit: 0, down: 0, up: 0, clicks: 0 };
    Object.assign(window, { groupFixtureInputs: inputs });
    const onDown = () => inputs.down++;
    const onUp = () => inputs.up++;
    const onClick = () => inputs.clicks++;
    const off = events.subscribe("controlsStart", () => inputs.orbit++);
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);
    surface.addEventListener("click", onClick);
    return () => {
      off();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointerup", onUp);
      surface.removeEventListener("click", onClick);
    };
  }, [events, gl]);
  return null;
}
function Fixtures() {
  useClearSceneSelectionOnEscape();
  const Viewport = params.has("webgpu") ? SceneWebGpuViewport : SceneViewport;
  return (
    <>
      <div id="groups">
        <Viewport bottomOverlayHeight={0} />
      </div>
      <div id="objects">
        <SceneObjectsPanel />
        <SceneObjectLifecycleEffect />
      </div>
    </>
  );
}
const settings = createUserSettingsStore();
createRoot(document.getElementById("fixture")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ThemeProvider>
        <UserSettingsStoreProvider store={settings}>
          <ProjectProviders projectId={projectId}>
            <SlotProvider
              features={[
                {
                  project: {
                    scene: params.has("exploded")
                      ? [CameraViewScene, SceneModels, Probe]
                      : [SceneModels, Probe],
                  },
                },
              ]}
            >
              <Fixtures />
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
