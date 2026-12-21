import "../../src/app/globals.css";
import { createRoot } from "react-dom/client";
import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useEditorActions } from "@camera-path/actions";
import { useEditorStoreApi } from "@camera-path/store";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { slots as anchors } from "@camera-path/feature-anchors";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneLights } from "@camera-path/feature-scene-models/scene/scene-lights";
import { SceneSkybox } from "@camera-path/feature-scene-models/scene/scene-skybox";
import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { SlotProvider } from "@camera-path/slots";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { SceneViewport } from "@host/ui/scene-editor/ui/scene-viewport";
import { SceneWebGpuViewport } from "@host/ui/scene-editor/ui/scene-webgpu-viewport";

const params = new URLSearchParams(location.search);
const projectId = params.get("project")!;
const model = params.get("model")!;
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
Object.assign(window, {
  readReviewSession: () => client.getQueryData(editorSessionQueryKey),
  refreshReviewSession: () =>
    client.invalidateQueries({ queryKey: editorSessionQueryKey, exact: true }),
});

function FrameProbe() {
  const { scene, camera } = useThree();
  const backend = useOptionalRenderPipeline()?.renderer.backend;
  const { orbitTarget } = useSceneServices();
  useLayoutEffect(() => {
    const read = () => {
      let x: number | undefined;
      scene.traverse((object) => {
        if (object.userData.sceneObjectID === model)
          x = object.matrixWorld.elements[12];
      });
      return {
        x,
        backend: backend
          ? "isWebGPUBackend" in backend && backend.isWebGPUBackend
            ? "webgpu"
            : "fallback"
          : "webgl",
        camera: [...camera.position.toArray(), ...camera.quaternion.toArray()],
        target: orbitTarget,
        revision: getProjectRevision(projectId),
      };
    };
    Object.assign(window, { readReviewFrame: read });
  }, [scene, camera, orbitTarget, backend]);
  return null;
}

function ReviewFenceProbe() {
  const store = useEditorStoreApi();
  const actions = useEditorActions();
  useLayoutEffect(() => {
    Object.assign(window, {
      finishReviewInSameTurn() {
        const intent = store.getState().sceneReview?.intent;
        if (!intent) throw new Error("Review did not start synchronously");
        actions.endSceneReview(intent);
      },
    });
    return () => {
      Reflect.deleteProperty(window, "finishReviewInSameTurn");
    };
  }, [store, actions]);
  return null;
}

const settings = createUserSettingsStore();
const Viewport =
  params.get("renderer") === "webgpu" ? SceneWebGpuViewport : SceneViewport;
createRoot(document.getElementById("fixture")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ThemeProvider>
        <UserSettingsStoreProvider store={settings}>
          <ProjectProviders projectId={projectId}>
            <SlotProvider
              features={[
                anchors,
                {
                  project: {
                    scene: [
                      SceneSkybox,
                      SceneModels,
                      SceneLights,
                      CameraViewScene,
                      FrameProbe,
                    ],
                  },
                },
              ]}
            >
              <ReviewFenceProbe />
              <Viewport bottomOverlayHeight={0} />
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
