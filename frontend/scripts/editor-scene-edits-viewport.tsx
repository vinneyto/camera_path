// Loopback-only test composition, not a second application route.
import { useEditorActions } from "@camera-path/actions";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { slots as anchors } from "@camera-path/feature-anchors";
import { slots as camera } from "@camera-path/feature-camera-view";
import { slots as grid } from "@camera-path/feature-scene-grid";
import { slots as models } from "@camera-path/feature-scene-models";
import {
  useViewportServices,
  ViewportProvider,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { Slot, SlotProvider } from "@camera-path/slots";
import {
  createUserSettingsStore,
  useChatComposerState,
  UserSettingsStoreProvider,
} from "@camera-path/store";
import { Canvas, useThree } from "@react-three/fiber";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Vector3 } from "three";
import { ProjectProviders } from "../apps/host/src/providers/project-providers";
import { configureWebGlViewport } from "../apps/host/src/ui/scene-editor/ui/configure-webgl-viewport";
import { EditorWindow } from "../apps/host/src/ui/scene-editor/ui/editor-window";
import { SceneContents } from "../apps/host/src/ui/scene-editor/ui/scene-contents";
import type { Vec3 } from "@camera-path/types/project";

declare global {
  interface Window {
    projectPoint(position: Vec3): { x: number; y: number };
    visibleObjects(): { id: string; position: Vec3; mesh: boolean }[];
  }
}

const queries = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const settings = createUserSettingsStore();
const params = new URLSearchParams(location.search);
const anchorTest = params.has("anchors");

function ObserveScene() {
  const { scene, camera, gl } = useThree();
  useLayoutEffect(() => {
    window.projectPoint = (position) => {
      const p = new Vector3(...position).project(camera);
      const { width, height } = gl.domElement.getBoundingClientRect();
      return { x: ((p.x + 1) * width) / 2, y: ((1 - p.y) * height) / 2 };
    };
    window.visibleObjects = () => {
      const objects: ReturnType<Window["visibleObjects"]> = [];
      scene.updateMatrixWorld(true);
      scene.traverseVisible((object) => {
        if (typeof object.userData.sceneObjectID !== "string") return;
        let mesh = false;
        object.traverseVisible((child) => {
          if (child.type === "Mesh") mesh = true;
        });
        objects.push({
          id: object.userData.sceneObjectID,
          position: object.getWorldPosition(new Vector3()).toArray(),
          mesh,
        });
      });
      return objects;
    };
  }, [camera, gl, scene]);
  return null;
}

function TestViewport() {
  const { orbitCamera } = useViewportServices();
  const { setActiveTool } = useEditorActions();
  const { message } = useChatComposerState();
  return (
    <>
      <button onClick={() => setActiveTool("anchor-height")}>
        Competing tool
      </button>
      <button onClick={() => setActiveTool(null)}>Idle tool</button>
      {anchorTest && <output aria-label="Chat draft">{message}</output>}
      <EditorWindow requestedRenderer="webgl" />
      <div style={{ position: "relative", width: 640, height: 480 }}>
        <Canvas
          camera={{ position: [4, 3, 6], fov: 42 }}
          onCreated={(state) => {
            configureWebGlViewport(state);
            state.camera.lookAt(0, 0, 0);
            orbitCamera.takeOwnership();
          }}
        >
          <SceneContents background={[0, 0, 0, 1]} dark={false} />
          <ObserveScene />
        </Canvas>
        {anchorTest && <Slot name="project.sceneOverlay" />}
      </div>
    </>
  );
}

function TestApp() {
  const [project, switchProject] = useState(params.get("project")!);
  return (
    <>
      <button onClick={() => switchProject(params.get("other")!)}>
        Switch project
      </button>
      <ProjectProviders key={project} projectId={project}>
        <ViewportProvider>
          <TestViewport />
        </ViewportProvider>
      </ProjectProviders>
    </>
  );
}

createRoot(document.body).render(
  <QueryClientProvider client={queries}>
    <AuthProvider>
      <UserSettingsStoreProvider store={settings}>
        <SlotProvider
          features={
            anchorTest
              ? [camera, grid, models, anchors]
              : [camera, grid, models]
          }
        >
          <TestApp />
        </SlotProvider>
      </UserSettingsStoreProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
