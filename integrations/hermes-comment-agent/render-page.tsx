import "../../frontend/src/app/globals.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { Matrix4, Texture } from "three";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { getListSceneObjectsQueryKey } from "@camera-path/api/client/generated/client";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneLights } from "@camera-path/feature-scene-models/scene/scene-lights";
import { SceneSkybox } from "@camera-path/feature-scene-models/scene/scene-skybox";
import { SlotProvider } from "@camera-path/slots";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import type { CommentSceneView, SceneObject } from "@camera-path/types/api";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { SceneViewport } from "@host/ui/scene-editor/ui/scene-viewport";

declare global { interface Window { commentPreviewFrames: number } }

const response = await fetch("/__comment_agent_preview/data");
const { objects, view } = (await response.json()) as { objects: SceneObject[]; view: CommentSceneView };
const projectId = objects[0].project_id;
const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
client.setQueryData(getListSceneObjectsQueryKey(projectId), {
  data: objects, status: 200, headers: new Headers({ ETag: '"0"' }),
});
const byId = new Map(objects.map((row) => [row.id, row]));
function visible(row: SceneObject) {
  const seen = new Set<string>();
  for (let node: SceneObject | undefined = row; node; node = node.parent_id ? byId.get(node.parent_id) : undefined) {
    if (!node.visible || seen.has(node.id)) return false;
    seen.add(node.id);
  }
  return true;
}
const meshes = objects.filter((row) => !row.skybox && !row.light && visible(row));
const panorama = objects.some((row) => row.skybox && visible(row));
const worldToView = new Matrix4().fromArray(view.view_matrix);
const viewToWorld = worldToView.clone().invert();
const projection = new Matrix4().fromArray(view.projection_matrix);
const projectionInverse = projection.clone().invert();
window.commentPreviewFrames = 0;

function CameraReplay() {
  const { camera, scene } = useThree();
  useFrame(() => {
    camera.matrixAutoUpdate = false;
    camera.matrix.copy(viewToWorld);
    camera.matrixWorld.copy(viewToWorld);
    viewToWorld.decompose(camera.position, camera.quaternion, camera.scale);
    camera.matrixWorldInverse.copy(worldToView);
    camera.projectionMatrix.copy(projection);
    camera.projectionMatrixInverse.copy(projectionInverse);
  });
  React.useEffect(() => addAfterEffect(() => {
    const ready = new Set<string>();
    scene.traverseVisible((object) => {
      if (typeof object.userData.sceneObjectID !== "string") return;
      object.traverseVisible((child) => {
        if (child.type === "Mesh") ready.add(object.userData.sceneObjectID);
      });
    });
    const sameView = camera.projectionMatrix.equals(projection) &&
      camera.matrixWorldInverse.elements.every((value, i) => Math.abs(value - worldToView.elements[i]) < 1e-8);
    if (sameView && meshes.every((row) => ready.has(row.id)) && (!panorama || scene.background instanceof Texture)) {
      window.commentPreviewFrames++;
    } else window.commentPreviewFrames = 0;
  }), [camera, scene]);
  return null;
}

document.body.style.margin = "0";
document.body.style.overflow = "hidden";
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ThemeProvider>
        <UserSettingsStoreProvider store={createUserSettingsStore()}>
          <ProjectProviders projectId={projectId}>
            <SlotProvider features={[{ project: { scene: [SceneModels, SceneLights, SceneSkybox, CameraReplay] } }]}>
              <main style={{ position: "fixed", inset: 0 }}>
                <SceneViewport onScenePointerLeave={() => {}} />
              </main>
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);