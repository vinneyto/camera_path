import "../../src/app/globals.css";
import { createRoot } from "react-dom/client";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { Raycaster, Texture, Vector2, Vector3, type Object3D } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { SparkGaussianRenderingBackend } from "@camera-path/scene-runtime/surface/adapters/spark/spark-gaussian-rendering-backend";
import { slots as grid } from "@camera-path/feature-scene-grid";
import type { Vec3 } from "@camera-path/types/project";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useEditorActions } from "@camera-path/actions";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import {
  getListAnchorsQueryKey,
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
  type listAnchorsResponse,
} from "@camera-path/api/client/generated/client";
import { slots as anchors } from "@camera-path/feature-anchors";
import { slots as playback } from "@camera-path/feature-playback";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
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
import { AnchorReviewProbe } from "./anchor-review-probe";

const params = new URLSearchParams(location.search);
const projectId = params.get("project")!;
const model = params.get("model")!;
const modelCache = params.has("modelCache");
const traceHandoff = params.has("handoff") || modelCache;
const traceStructural = params.has("structural") || modelCache;
if (modelCache) {
  const counts = { glb: 0, splat: 0 };
  const parse = GLTFLoader.prototype.parseAsync;
  GLTFLoader.prototype.parseAsync = function (...args) {
    counts.glb++;
    return parse.apply(this, args);
  };
  const create = SparkGaussianRenderingBackend.prototype.createCloud;
  SparkGaussianRenderingBackend.prototype.createCloud = function (...args) {
    counts.splat++;
    return create.apply(this, args);
  };
  Object.assign(window, { readLoaderCounts: () => ({ ...counts }) });
}
const reviewFrames: unknown[] = [];
// Monotonic for this fixture page even if the frame probe effect restarts.
let acknowledgedAfter = false;
const placement = params.has("placement");
const anchorReview = params.has("anchorReview");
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
  refreshReviewAnchors: async () => {
    const queryKey = getListAnchorsQueryKey(projectId);
    await client.invalidateQueries({ queryKey, exact: true });
    return client
      .getQueryData<listAnchorsResponse>(queryKey)
      ?.headers.get("ETag");
  },
});

function owningPlacement(mesh: Object3D) {
  for (let owner = mesh.parent; owner; owner = owner.parent)
    if (typeof owner.userData.sceneObjectID === "string") return owner;
}

function FrameProbe() {
  const activeProject = useProjectId();
  const { scene, camera, gl } = useThree();
  const { frameCapture, orbitCamera } = useViewportServices();
  const { selectObject, setActiveTool } = useEditorActions();
  const store = useEditorStoreApi();
  const pipeline = useOptionalRenderPipeline();
  const backend = pipeline?.renderer.backend;
  const afterRender = pipeline?.registerAfterRender ?? addAfterEffect;
  const { orbitTarget, reviewAfter } = useSceneServices();
  useLayoutEffect(() => {
    if (!modelCache) return;
    Object.assign(window, {
      refreshModelCacheScene: () =>
        client.invalidateQueries({
          queryKey: getListSceneObjectsQueryKey(activeProject),
          exact: true,
        }),
      frameCacheFixture: () => {
        if (!orbitCamera.current) return false;
        orbitCamera.current.set(
          {
            position: [0, 0, 8],
            target: [0, 0, 0],
            fov: 36,
            zoom: 1,
            near: 0.1,
            far: 100,
          },
          () => orbitCamera.takeOwnership(),
        );
        return true;
      },
      projectCacheProbe: (points: Vec3[]) =>
        points.map((point) => {
          const v = new Vector3(...point).project(camera);
          const { width, height } = gl.domElement.getBoundingClientRect();
          return [
            Math.round(((v.x + 1) * width) / 2),
            Math.round(((1 - v.y) * height) / 2),
          ];
        }),
    });
  }, [activeProject, camera, gl, orbitCamera]);
  const drawing = useRef(false);
  useFrame(() => {
    drawing.current = traceHandoff;
  });
  const trace = useRef<{ preview: boolean; tool: string | null }[] | null>(
    null,
  );
  useFrame(() => {
    trace.current?.push({
      preview: !!reviewAfter,
      tool: store.getState().tool.activeTool,
    });
  });
  useLayoutEffect(() => {
    if (!placement) return;
    Object.assign(window, {
      startPlacementTrace: () => (trace.current = []),
      stopPlacementTrace: () => {
        const frames = trace.current;
        trace.current = null;
        return frames;
      },
      readPlacementDraft: () =>
        store.getState().desktopCommentDraft ??
        store.getState().mobilePointSelection,
      readPlacementTool: () => store.getState().tool.activeTool,
      setFixtureTool: setActiveTool,
      placementSample: (point: Vec3) => {
        const ndc = new Vector3(...point).project(camera);
        const bounds = gl.domElement.getBoundingClientRect();
        const x = bounds.left + ((ndc.x + 1) * bounds.width) / 2;
        const y = bounds.top + ((1 - ndc.y) * bounds.height) / 2;
        const ray = new Raycaster();
        ray.setFromCamera(new Vector2(ndc.x, ndc.y), camera);
        const owners = new Map<Object3D, string>();
        scene.traverseVisible((object) => {
          if (object.type !== "Mesh") return;
          const owner = owningPlacement(object);
          if (owner) owners.set(object, owner.userData.sceneObjectID);
        });
        const hits = ray.intersectObjects([...owners.keys()], false);
        return {
          x,
          y,
          onCanvas: document.elementFromPoint(x, y) === gl.domElement,
          ids: [...new Set(hits.map(({ object }) => owners.get(object)))],
          sort: reviewAfter?.objects.find(({ id }) => id === model)?.sort_order,
        };
      },
    });
  }, [scene, camera, gl, reviewAfter, setActiveTool, store]);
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
            if (child.type === "Mesh" && owningPlacement(child) === object)
              meshReady = true;
          });
        }
      });
      const visibleModels: {
        id: string;
        owner: string;
        meshCount: number;
        position?: number[];
        gaussianOwner?: string;
      }[] = [];
      if (traceHandoff)
        scene.traverseVisible((object) => {
          const id = object.userData.sceneObjectID;
          if (typeof id !== "string") return;
          let meshCount = 0;
          let gaussianOwner: string | undefined;
          object.traverseVisible((child) => {
            if (child.type === "Mesh" && owningPlacement(child) === object)
              meshCount++;
            if (child !== object && child.name === id)
              gaussianOwner = child.uuid;
          });
          visibleModels.push({
            id,
            owner: object.uuid,
            meshCount,
            ...(traceStructural && {
              position: object.matrixWorld.elements.slice(12, 15),
            }),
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
                  ...(placement || anchorReview ? [grid] : []),
                  {
                    project: {
                      scene: [
                        SceneSkybox,
                        SceneModels,
                        CameraViewScene,
                        FrameProbe,
                        ...(anchorReview ? [AnchorReviewProbe] : []),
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
