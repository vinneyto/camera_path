import "../../src/app/globals.css";
import { createRoot } from "react-dom/client";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { Texture } from "three";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useEditorActions } from "@camera-path/actions";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import {
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { slots as anchors } from "@camera-path/feature-anchors";
import { slots as playback } from "@camera-path/feature-playback";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneLights } from "@camera-path/feature-scene-models/scene/scene-lights";
import { SceneSkybox } from "@camera-path/feature-scene-models/scene/scene-skybox";
import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { SlotProvider } from "@camera-path/slots";
import { useProjectId } from "@camera-path/store";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { ProjectScene } from "@host/ui/project-workspace/ui/project-scene";
import { useElementHeight } from "@host/ui/project-workspace/ui/use-element-height";

const params = new URLSearchParams(location.search);
const projectId = params.get("project")!;
const model = params.get("model")!;
const traceHandoff = params.has("handoff");
const reviewFrames: unknown[] = [];
// Monotonic for this fixture page even if the frame probe effect restarts.
let acknowledgedAfter = false;
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
Object.assign(window, {
  readReviewSession: () => client.getQueryData(editorSessionQueryKey),
  refreshReviewSession: () =>
    client.invalidateQueries({ queryKey: editorSessionQueryKey, exact: true }),
  refreshReviewPins: () =>
    client.invalidateQueries({
      queryKey: getListCommentPinsQueryKey(projectId),
    }),
  refreshReviewCanonical: () =>
    client.invalidateQueries({
      queryKey: getListSceneObjectsQueryKey(projectId),
      exact: true,
    }),
});

function FrameProbe() {
  const activeProject = useProjectId();
  const { scene, camera } = useThree();
  const { frameCapture } = useViewportServices();
  const { selectObject } = useEditorActions();
  const store = useEditorStoreApi();
  const pipeline = useOptionalRenderPipeline();
  const backend = pipeline?.renderer.backend;
  const afterRender = pipeline?.registerAfterRender ?? addAfterEffect;
  const { orbitTarget } = useSceneServices();
  const drawing = useRef(false);
  useFrame(() => {
    drawing.current = traceHandoff;
  });
  useLayoutEffect(() => {
    acknowledgedAfter ||= !!store.getState().pendingScenePreview?.rendered;
    const unsubscribe = store.subscribe((state) => {
      acknowledgedAfter ||= !!state.pendingScenePreview?.rendered;
    });
    const read = () => {
      let x: number | undefined;
      let meshReady = false;
      const meshOwnerIds: string[] = [];
      const ids = new Set<string>();
      scene.traverse((object) => {
        if (typeof object.userData.sceneObjectID === "string")
          ids.add(object.userData.sceneObjectID);
        if (object.userData.sceneObjectID === model)
          x = object.matrixWorld.elements[12];
        // The GLB owner and empty group exist before it attaches its meshes.
        if (object.userData.sceneObjectID === params.get("mesh")) {
          meshOwnerIds.push(object.uuid);
          object.traverseVisible((child) => {
            if (child.type === "Mesh") meshReady = true;
          });
        }
      });
      const visibleModels: {
        id: string;
        owner: string;
        meshCount: number;
        gaussianOwner?: string;
      }[] = [];
      if (traceHandoff)
        scene.traverseVisible((object) => {
          const id = object.userData.sceneObjectID;
          if (typeof id !== "string") return;
          let meshCount = 0;
          let gaussianOwner: string | undefined;
          object.traverseVisible((child) => {
            if (child.type === "Mesh") meshCount++;
            if (child !== object && child.name === id)
              gaussianOwner = child.uuid;
          });
          visibleModels.push({
            id,
            owner: object.uuid,
            meshCount,
            gaussianOwner,
          });
        });
      return {
        project: activeProject,
        x,
        ids: [...ids],
        visibleModels,
        backend: backend
          ? "isWebGPUBackend" in backend && backend.isWebGPUBackend
            ? "webgpu"
            : "fallback"
          : "webgl",
        camera: [...camera.position.toArray(), ...camera.quaternion.toArray()],
        target: orbitTarget,
        viewMatrix: frameCapture.readView()?.view_matrix,
        meshReady,
        meshOwners: meshOwnerIds.length,
        meshOwnerIds,
        panorama:
          scene.background instanceof Texture &&
          scene.background.image instanceof HTMLImageElement
            ? {
                owner: scene.background.uuid,
                url: scene.background.image.getAttribute("src"),
              }
            : null,
        held: !!store.getState().sceneApplyHandoff,
        applyEnabled: Array.from(document.querySelectorAll("button")).some(
          (button) =>
            !button.disabled && button.textContent?.trim() === "Apply changes",
        ),
        acknowledgedAfter,
        revision: getProjectRevision(activeProject),
      };
    };
    Object.assign(window, {
      readReviewFrame: read,
      readReviewMobilePoint: () => store.getState().mobilePointSelection,
      selectReviewObject: (id: string | null) => selectObject({ id }),
    });
    const stop = traceHandoff
      ? afterRender(() => {
          if (!drawing.current) return;
          drawing.current = false;
          reviewFrames.push(read());
        })
      : undefined;
    if (traceHandoff) Object.assign(window, { reviewFrames });
    return () => {
      unsubscribe();
      stop?.();
    };
  }, [
    scene,
    camera,
    orbitTarget,
    backend,
    afterRender,
    frameCapture,
    selectObject,
    store,
    activeProject,
  ]);
  return null;
}

const settings = createUserSettingsStore();
function ReviewScene() {
  const { elementRef, height } = useElementHeight(true);
  const bottomOverlayHeight = height ? height + 12 : 0;
  return (
    <div
      className="relative flex h-full flex-col"
      style={
        {
          "--project-bottom-overlay": `${bottomOverlayHeight}px`,
          "--project-timeline-inset": height
            ? `calc(${height}px + var(--spacing) * 3)`
            : undefined,
        } as CSSProperties
      }
    >
      <ProjectScene
        rendererBackend={
          params.get("renderer") === "webgpu" ? "webgpu" : "webgl"
        }
        bottomOverlayRef={elementRef}
        bottomOverlayHeight={bottomOverlayHeight}
      />
    </div>
  );
}
function Fixture() {
  const [activeProject, setProject] = useState(projectId);
  useLayoutEffect(() => {
    Object.assign(window, { switchReviewProject: setProject });
  }, []);
  return (
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ThemeProvider>
          <UserSettingsStoreProvider store={settings}>
            <ProjectProviders key={activeProject} projectId={activeProject}>
              <SlotProvider
                features={[
                  anchors,
                  playback,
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
                <ReviewScene />
              </SlotProvider>
            </ProjectProviders>
          </UserSettingsStoreProvider>
        </ThemeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
createRoot(document.getElementById("fixture")!).render(<Fixture />);
