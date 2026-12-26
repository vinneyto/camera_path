import { createRoot } from "react-dom/client";
import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { Vector3 } from "three";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getListSceneObjectsQueryKey } from "@camera-path/api/client/generated/client";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneObjectsPanel } from "@camera-path/feature-scene-models/ui/scene-objects-panel";
import { SceneObjectLifecycleEffect } from "@camera-path/feature-scene-models/model/scene-object-lifecycle-effect";
import {
  GROUP_FOCUS_OUTSIDE_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { SELECTION_OUTLINE_MASK_LAYER } from "../../packages/render-pipeline/src/selection-outline-constants";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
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
client.setQueryData(
  editorSessionQueryKey,
  params.has("guest")
    ? null
    : { user_id: "editor", username: "editor", session_id: "fixture-session" },
);
rememberProjectRevision(projectId, 7);

function Probe() {
  const { scene, camera, gl, controls } = useThree();
  const backend = useOptionalRenderPipeline()?.renderer.backend;
  const store = useEditorStoreApi();
  const { canvasSelection } = useViewportServices();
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
      scene.traverse((object) => {
        if (object.name.startsWith("widget:"))
          widgets.push(object.name.slice(7));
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
      return {
        ids,
        widgets,
        rings,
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
        pick: (point: { x: number; y: number }) =>
          canvasSelection.current?.pick(point),
        frame() {
          camera.position.set(0, 0, 10);
          camera.lookAt(0, 0, 0);
          camera.updateWorldMatrix(true, false);
          const orbit = controls as unknown as
            { target: Vector3; update(): void } | undefined;
          if (orbit) {
            orbit.target.set(0, 0, 0);
            orbit.update();
          }
        },
      },
    });
  }, [scene, camera, gl, controls, backend, store, canvasSelection]);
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
              features={[{ project: { scene: [SceneModels, Probe] } }]}
            >
              <Fixtures />
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
