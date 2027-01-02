import "../../src/app/globals.css";
import { createRoot } from "react-dom/client";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import {
  Matrix4,
  MeshBasicMaterial,
  Raycaster,
  Texture,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Object3D,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { SparkGaussianRenderingBackend } from "@camera-path/scene-runtime/surface/adapters/spark/spark-gaussian-rendering-backend";
import { SceneModelSourceCache } from "@camera-path/scene-runtime/surface/model/scene-model-source-cache";
import { slots as grid } from "@camera-path/feature-scene-grid";
import type { Vec3 } from "@camera-path/types/project";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  getProjectRevision,
  orvalFetch,
} from "@camera-path/api/client/orval-fetch";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useProjectUpdates } from "@camera-path/api/project/use-project-updates";
import { useEditorActions } from "@camera-path/actions";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import {
  getGetCompiledTrajectoryQueryKey,
  getGetLidarTimelineQueryKey,
  getListAnchorsQueryKey,
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
  listSceneObjects,
  type getLidarTimelineResponse,
  type listAnchorsResponse,
  type listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import { slots as anchors } from "@camera-path/feature-anchors";
import { slots as measurements } from "@camera-path/feature-measurements";
import { slots as playback } from "@camera-path/feature-playback";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import { slots as cameraView } from "@camera-path/feature-camera-view";
import { slots as trajectory } from "@camera-path/feature-trajectory";
import { slots as aim } from "@camera-path/feature-camera-aim";
import { slots as orientation } from "@camera-path/feature-camera-orientation";
import { slots as depthOfField } from "@camera-path/feature-depth-of-field";
import { slots as speed } from "@camera-path/feature-speed-track";
import { slots as lidar } from "@camera-path/feature-lidar";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneSkybox } from "@camera-path/feature-scene-models/scene/scene-skybox";
import {
  CLICKABLE,
  SELECTABLE,
  configureInteractiveRaycasterLayers,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { findInteractiveSceneObject } from "@camera-path/scene-runtime/interaction/find-interactive-scene-object";
import { raycastSceneAtPointer } from "@camera-path/scene-runtime/interaction/raycast-scene-at-pointer";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useTrajectoryPose } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { Slot, SlotProvider } from "@camera-path/slots";
import { readDesktopCommentSelection, useProjectId } from "@camera-path/store";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { UserSettingsProvider } from "@host/providers/user-settings-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { ProjectScene } from "@host/ui/project-workspace/ui/project-scene";
import { ProjectWorkspace } from "@host/ui/project-workspace/ui/project-workspace";
import { useElementHeight } from "@host/ui/project-workspace/ui/use-element-height";
import { useClearSceneSelectionOnEscape } from "@host/ui/project-workspace/ui/use-clear-scene-selection-on-escape";
import { GroupCommentProbe } from "./group-comment-probe";
import { AnchorReviewProbe } from "./anchor-review-probe";
import { LidarSubmissionProbe } from "./lidar-submission-probe";

const params = new URLSearchParams(location.search);
const projectId = params.get("project")!;
const model = params.get("model")!;
const modelCache = params.has("modelCache");
const traceHandoff = params.has("handoff") || modelCache;
const traceStructural = params.has("structural") || modelCache;
const trajectoryReview = params.has("trajectory");
const wheelSettings = params.has("wheelSettings");
const screenshotReview = params.has("screenshot");
const screenshotPerf = params.has("screenshotPerf");
const timelineReview = params.has("timelines");
const workspaceLidarFailure = params.has("workspaceLidarFailure");
const submissionProbe = params.has("submission");
const lidarSuccessor = params.has("lidarSuccessor");
if (modelCache) {
  const counts = { glb: 0, splat: 0 };
  const leases: { path: string; lease: string }[] = [];
  const acquire = SceneModelSourceCache.prototype.acquire;
  SceneModelSourceCache.prototype.acquire = function (...args) {
    const url = new URL(args[1], location.origin);
    const lease = url.searchParams.get("fixture_lease");
    if (
      url.pathname.startsWith("/lease-retry/") &&
      (lease === "A" || lease === "B")
    ) {
      leases.push({ path: url.pathname.slice("/lease-retry".length), lease });
    }
    return acquire.apply(this, args);
  };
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
  Object.assign(window, {
    readLoaderCounts: () => ({ ...counts }),
    readFixtureLeaseAcquisitions: () => leases.slice(),
  });
}
const reviewFrames: { frameKind?: string }[] = [];
// Monotonic for this fixture page even if the frame probe effect restarts.
let acknowledgedAfter = false;
const placement = params.has("placement");
const groupComments = params.has("groupComments");
const shared = params.has("shared");
const anchorReview = params.has("anchorReview");
const appearanceLease = params.has("appearanceLease");
const appearanceMeshPoint = new Vector3(
  ...((params.get("appearanceLease")?.split(",").map(Number) ?? [
    0, 0, 0,
  ]) as Vec3),
);
const comparisonStamps = new WeakMap<object, number>();
let lastComparisonStamp = 0;
const client = new QueryClient({
  defaultOptions: {
    queries: workspaceLidarFailure
      ? { refetchOnWindowFocus: false, retry: 1, staleTime: 10_000 }
      : { staleTime: Infinity, retry: false },
  },
});
if (workspaceLidarFailure)
  Object.assign(window, {
    readWorkspaceLidarQuery: () => {
      const state = client.getQueryState<getLidarTimelineResponse>(
        getGetLidarTimelineQueryKey(projectId),
      );
      return (
        state && {
          status: state.status,
          fetchStatus: state.fetchStatus,
          failures: state.fetchFailureCount,
          tag: state.data?.headers.get("ETag"),
        }
      );
    },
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
  refreshReviewTrajectory: () =>
    client.invalidateQueries({
      queryKey: getGetCompiledTrajectoryQueryKey(projectId),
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
  const get = useThree((state) => state.get);
  const { frameCapture, orbitCamera } = useViewportServices();
  const { changeChatMessage, selectObject, setActiveTool } = useEditorActions();
  const store = useEditorStoreApi();
  const pipeline = useOptionalRenderPipeline();
  const backend = pipeline?.renderer.backend;
  const afterRender = pipeline?.registerAfterRender ?? addAfterEffect;
  const {
    backend: surfaceBackend,
    orbitTarget,
    reviewAfter,
    applyHandoff,
    capturePresentation,
    renderObjects,
  } = useSceneServices();
  const sharedPresentation = shared ? reviewAfter : null;
  const placementParent = surfaceBackend.container ?? scene;
  useLayoutEffect(() => {
    if (!timelineReview) return;
    let mounted = true;
    const canvas = gl.domElement;
    Object.assign(window, {
      timelineOrbitMount: {
        project: activeProject,
        isMounted: () =>
          mounted &&
          canvas.isConnected &&
          get().gl === gl &&
          !!orbitCamera.current,
        captureRenderer: () => frameCapture.capturePresentedRenderer(),
        frameSequence: () => frameCapture.readFrame()?.sequence,
        isSubmissionIdle: () => {
          const { frameloop, internal } = get();
          return frameloop === "never" && internal.frames === 0;
        },
      },
    });
    return () => {
      mounted = false;
    };
  }, [activeProject, frameCapture, get, gl, orbitCamera]);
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
            // Leave all placements unobscured by the real desktop thread.
            position: [-0.65, 0, 8],
            target: [-0.65, 0, 0],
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
  const pose = useTrajectoryPose();
  const appearancePresentation = appearanceLease ? reviewAfter : undefined;
  const appearanceMeshUrl = appearanceLease
    ? renderObjects?.find(({ id }) => id === params.get("mesh"))?.download_url
    : undefined;
  const { trajectory: drawnTrajectory } = useDisplayedTrajectory();
  const committedSuccessor =
    !!reviewAfter && reviewAfter === applyHandoff?.successor;
  useLayoutEffect(() => {
    if (!submissionProbe) return;
    const { set, setFrameloop } = get();
    let mode: "never" | "demand" | undefined;
    let requestedMode = get().frameloop;
    // Canvas.configure reapplies its own frameloop prop on parent commits.
    set({
      setFrameloop: (requested) => {
        requestedMode = requested;
        setFrameloop(mode ?? requested);
      },
    });
    Object.assign(window, {
      setSubmissionLoop: (next: NonNullable<typeof mode> | "restore") => {
        mode = next === "restore" ? undefined : next;
        setFrameloop(mode ?? requestedMode);
        if (next !== "never") get().invalidate();
      },
    });
    return () => set({ setFrameloop });
  }, [get]);
  const frameKind = useRef<string>(undefined);
  const drawing = useRef(false);
  useFrame(() => {
    drawing.current = traceHandoff;
    frameKind.current = capturePresentation
      ? "capture"
      : reviewAfter && reviewAfter === applyHandoff?.successor
        ? "successor"
        : applyHandoff?.heldBase
          ? "held"
          : undefined;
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
    if (!placement && !trajectoryReview && !shared && !screenshotReview) return;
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
      captureReviewPixels: async (witness?: Vec3) => {
        const { frame, pixels } = await frameCapture.requestPresentedPixels(
          new AbortController().signal,
        );
        const { view_matrix, projection_matrix } = frame.sceneView;
        const view = new Matrix4().fromArray(view_matrix);
        const point =
          witness &&
          new Vector3(...witness)
            .applyMatrix4(view)
            .applyMatrix4(new Matrix4().fromArray(projection_matrix));
        const sample =
          point && Math.abs(point.x) < 1 && Math.abs(point.y) < 1
            ? Array.from(
                pixels
                  .getContext("2d")!
                  .getImageData(
                    Math.floor(((point.x + 1) * pixels.width) / 2),
                    Math.floor(((1 - point.y) * pixels.height) / 2),
                    1,
                    1,
                  ).data,
              )
            : undefined;
        return {
          png: pixels.toDataURL(),
          cameraZ: view.invert().elements[14],
          sample,
        };
      },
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
  }, [scene, camera, gl, reviewAfter, setActiveTool, store, frameCapture]);
  useLayoutEffect(() => {
    if (!screenshotReview) return;
    const witnesses = [-1.25, 1.25].map((x) => new Vector3(x, 0, 0.51));
    const projected = () => [
      ...witnesses.map((point) => {
        const { x, y } = point.clone().project(camera);
        return [(x + 1) / 2, (1 - y) / 2];
      }),
      [0.1, 0.1], // Clear sky, away from the test placements and ground grid.
    ];
    const sample = document.createElement("canvas");
    sample.width = sample.height = 1;
    const ctx = sample.getContext("2d", { willReadFrequently: true })!;
    const frames: unknown[] = [];
    let active = false;
    let last = gl.info.render.frame;
    Object.assign(window, {
      screenshotWitnesses: projected,
      startScreenshotTrace: () => {
        frames.length = 0;
        active = true;
      },
      finishScreenshotTrace: () => {
        active = false;
        return frames;
      },
      screenshotView: () => frameCapture.readView(),
      screenshotComparisonRevision: () => ({
        preview: store.getState().pendingScenePreview?.etag,
        scene: getProjectRevision(activeProject),
      }),
    });
    return afterRender(() => {
      if (!active || gl.info.render.frame === last) return;
      last = gl.info.render.frame;
      const { domElement: canvas } = gl;
      frames.push({
        view: frameCapture.readView(),
        frameKind: frameKind.current,
        samples: projected().map(([x, y]) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.drawImage(
            canvas,
            Math.floor(x * canvas.width),
            Math.floor(y * canvas.height),
            1,
            1,
            0,
            0,
            1,
            1,
          );
          return Array.from(ctx.getImageData(0, 0, 1, 1).data);
        }),
      });
    });
  }, [activeProject, afterRender, camera, frameCapture, gl, store]);
  useLayoutEffect(() => {
    if (!screenshotPerf || !(gl instanceof WebGLRenderer)) return;
    const measureScreenshotFrames = () => {
      const context = gl.getContext();
      const debug = context.getExtension("WEBGL_debug_renderer_info");
      const renderer =
        debug && context.getParameter(debug.UNMASKED_RENDERER_WEBGL);
      if (typeof renderer !== "string" || !renderer.includes("SwiftShader"))
        throw new Error(`Not running on SwiftShader: ${renderer}`);
      const owner = orbitCamera.current;
      if (!owner) throw new Error("Orbit camera not mounted");
      const pose = owner.get();
      const authorize = () => orbitCamera.takeOwnership();
      const pixel = new Uint8Array(4);
      const readBack = () => {
        if (gl.getRenderTarget() !== null)
          throw new Error("Expected the default WebGL framebuffer");
        // Chromium implements WebGL finish() as flush(). Unlike that call,
        // a synchronous readPixels must wait for the submitted canvas draw.
        context.readPixels(
          context.drawingBufferWidth >> 1,
          context.drawingBufferHeight >> 1,
          1,
          1,
          context.RGBA,
          context.UNSIGNED_BYTE,
          pixel,
        );
      };
      const draw = (dx: number) => {
        const last = gl.info.render.frame;
        const oldX = camera.position.x;
        const [x, y, z] = pose.position;
        owner.set({ ...pose, position: [x + dx, y, z] }, authorize);
        readBack(); // Drain earlier commands before the timed draw.
        const start = performance.now();
        get().advance(performance.now(), false);
        context.finish();
        readBack();
        const ms = performance.now() - start;
        if (
          gl.info.render.frame <= last ||
          !gl.info.render.calls ||
          camera.position.x === oldX ||
          context.getError() !== context.NO_ERROR
        )
          throw new Error(
            "No verified camera-changing WebGL draw and readback",
          );
        return ms;
      };
      try {
        for (const x of [0.08, -0.08, 0.08]) draw(x);
        const warmMs = Array.from({ length: 9 }, (_, i) =>
          draw(i % 2 ? 0.08 : -0.08),
        );
        return {
          renderer,
          drawingBuffer: [
            context.drawingBufferWidth,
            context.drawingBufferHeight,
          ],
          dpr: gl.getPixelRatio(),
          deviceDpr: window.devicePixelRatio,
          method:
            "actual R3F draw through synchronous 1-pixel default-framebuffer readback",
          warmMs,
        };
      } finally {
        owner.set(pose, authorize);
        get().invalidate();
      }
    };
    Object.assign(window, { measureScreenshotFrames });
  }, [camera, get, gl, orbitCamera]);
  useLayoutEffect(() => {
    acknowledgedAfter ||= !!store.getState().pendingScenePreview?.rendered;
    const unsubscribe = store.subscribe((state) => {
      acknowledgedAfter ||= !!state.pendingScenePreview?.rendered;
    });
    function placementId(object: Object3D) {
      // SceneObjectInteractor mounts flat world-matrix groups under the
      // surface provider's renderer container (or the bare scene). Loaded
      // glTF descendants can carry arbitrary userData beneath these roots.
      if (
        screenshotReview &&
        (object.parent !== placementParent ||
          object.type !== "Group" ||
          object.matrixAutoUpdate)
      )
        return;
      const id: unknown = object.userData.sceneObjectID;
      if (typeof id === "string") return id;
    }
    const belongsTo = (mesh: Object3D, root: Object3D) =>
      // Screenshot placements are flat, so no other placement can be below root.
      screenshotReview || owningPlacement(mesh) === root;
    const read = () => {
      if (
        appearancePresentation &&
        !comparisonStamps.has(appearancePresentation)
      )
        comparisonStamps.set(appearancePresentation, ++lastComparisonStamp);
      let x: number | undefined;
      let meshReady = false;
      let nestedPlacementTag = false;
      const meshOwnerIds: string[] = [];
      const ids = new Set<string>();
      scene.traverse((object) => {
        const id = placementId(object);
        if (id !== undefined) ids.add(id);
        if (id === model) x = object.matrixWorld.elements[12];
        // The GLB owner and empty group exist before it attaches its meshes.
        if (id === params.get("mesh")) {
          meshOwnerIds.push(object.uuid);
          object.traverseVisible((child) => {
            if (child.type === "Mesh" && belongsTo(child, object))
              meshReady = true;
            if (
              screenshotReview &&
              child !== object &&
              typeof child.userData.sceneObjectID === "string"
            )
              nestedPlacementTag = true;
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
      const anchorRings: number[][] = [];
      const anchorHandles: number[][] = [];
      if (submissionProbe)
        scene.traverseVisible((object) => {
          const position = () =>
            object.getWorldPosition(new Vector3()).toArray();
          if (object.name === "anchor-height-handle")
            anchorHandles.push(position());
          else if (
            "material" in object &&
            object.material instanceof MeshBasicMaterial &&
            object.material.map?.image instanceof HTMLImageElement &&
            new URL(object.material.map.image.src).pathname ===
              "/anchor-target.png"
          )
            anchorRings.push(position());
        });
      if (traceHandoff)
        scene.traverseVisible((object) => {
          const id = placementId(object);
          if (id === undefined) return;
          let meshCount = 0;
          let gaussianOwner: string | undefined;
          object.traverseVisible((child) => {
            if (child.type === "Mesh" && belongsTo(child, object)) meshCount++;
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
      const canonicalScene = shared
        ? client.getQueryData<listSceneObjectsResponse>(
            getListSceneObjectsQueryKey(activeProject),
          )
        : undefined;
      const selectedComment = shared
        ? readDesktopCommentSelection(store.getState())
        : null;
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
        ...(trajectoryReview && {
          frameKind: frameKind.current,
          poseZ: pose.current?.position[2],
          trajectoryRevision: drawnTrajectory?.revision,
          forward: camera.getWorldDirection(new Vector3()).toArray(),
          cameraMode: store.getState().camera.cameraMode,
          playback: store.getState().playback,
          selectedTrajectory: store.getState().previewTrajectorySelected,
        }),
        target: orbitTarget,
        viewMatrix: frameCapture.readView()?.view_matrix,
        meshReady,
        meshOwners: meshOwnerIds.length,
        meshOwnerIds,
        ...(screenshotReview && { nestedPlacementTag }),
        ...(appearanceLease && {
          comparisonStamp:
            appearancePresentation &&
            comparisonStamps.get(appearancePresentation),
          meshUrl: appearanceMeshUrl,
          meshNdc: appearanceMeshPoint.clone().project(camera).toArray(),
        }),
        panorama:
          scene.background instanceof Texture &&
          scene.background.image instanceof HTMLImageElement
            ? {
                owner: scene.background.uuid,
                url: scene.background.image.getAttribute("src"),
              }
            : null,
        held: !!store.getState().sceneApplyHandoff,
        successorStaged: !!store.getState().sceneApplyHandoff?.successor,
        ...(submissionProbe && {
          committedSuccessor,
          anchorRings,
          anchorHandles,
        }),
        applyEnabled: Array.from(document.querySelectorAll("button")).some(
          (button) =>
            !button.disabled && button.textContent?.trim() === "Apply changes",
        ),
        acknowledgedAfter,
        revision: getProjectRevision(activeProject),
        ...(shared && {
          selected: selectedComment,
          proposalRevision:
            selectedComment?.kind === "comment"
              ? store
                  .getState()
                  .pendingScenePreview?.status.get(selectedComment.id)?.revision
              : undefined,
          canonicalRevision: canonicalScene?.headers.get("ETag"),
          files: (
            sharedPresentation?.objects ??
            (canonicalScene?.status === 200 ? canonicalScene.data : [])
          )
            .filter(({ id }) => id === model)
            .map(({ library_asset_file_id, library_asset_id }) => [
              library_asset_id,
              library_asset_file_id,
            ]),
        }),
      };
    };
    Object.assign(window, {
      readReviewFrame: read,
      secondsAtReviewRouteProgress: (progress: number) =>
        getProjectClock(drawnTrajectory ?? null).secondsAtLegacyProgress(
          progress,
        ),
      readReviewChatMessage: () => store.getState().chatComposer.message,
      readReviewMobilePoint: () => store.getState().mobilePointSelection,
      selectReviewObject: (id: string | null) => selectObject({ id }),
    });
    const drawCount = () =>
      pipeline?.renderer.info.render.calls ?? gl.info.render.frame;
    let drawn = drawCount();
    const stop = traceHandoff
      ? afterRender(() => {
          const current = drawCount();
          if (!drawing.current || drawn === current) return;
          drawn = current;
          drawing.current = false;
          reviewFrames.push({ ...read(), frameKind: frameKind.current });
        })
      : undefined;
    if (submissionProbe) {
      const ray = new Raycaster();
      configureInteractiveRaycasterLayers(ray);
      const stepSubmissionFrame = () => {
        const before = drawCount();
        get().advance(get().clock.elapsedTime + 1 / 60);
        return {
          draws: drawCount() - before,
          sequence: frameCapture.readFrame()?.sequence,
        };
      };
      Object.assign(window, {
        probeSubmissionPick: (point: Vec3) => {
          const { camera } = get();
          camera.updateWorldMatrix(true, false);
          const ndc = new Vector3(...point).project(camera);
          const rect = gl.domElement.getBoundingClientRect();
          const x = rect.left + ((ndc.x + 1) * rect.width) / 2;
          const y = rect.top + ((1 - ndc.y) * rect.height) / 2;
          const hits = raycastSceneAtPointer(ray, get(), rect, {
            clientX: x,
            clientY: y,
          });
          const owner = findInteractiveSceneObject(hits, [
            CLICKABLE,
            SELECTABLE,
          ]);
          return {
            x,
            y,
            onCanvas: document.elementFromPoint(x, y) === gl.domElement,
            id: owner?.userData.sceneObjectID ?? null,
            part: hits[0]?.object.name ?? null,
          };
        },
        clearSubmissionChat: () => changeChatMessage(""),
        readSubmissionWitness: () => ({
          calls: drawCount(),
          sequence: frameCapture.readFrame()?.sequence,
          lastDraw: reviewFrames.at(-1)?.frameKind,
        }),
        stepSubmissionFrame,
        observeSubmissionRevision: () =>
          orvalFetch(
            `/api/v1/projects/${activeProject}/scene-objects?submission=1`,
            { method: "GET" },
          ),
        stepAfterRendererSwap: () => {
          frameCapture.connect(() => get().invalidate());
          return stepSubmissionFrame();
        },
        stepAfterSceneRefresh: async () => {
          const scene = await listSceneObjects(activeProject);
          client.setQueryData(
            getListSceneObjectsQueryKey(activeProject),
            scene,
          );
          return { ...stepSubmissionFrame(), etag: scene.headers.get("etag") };
        },
      });
    }
    if (lidarSuccessor || params.has("playbackOnly"))
      Object.assign(window, {
        readSavedLidar: () => {
          const response = client.getQueryData<getLidarTimelineResponse>(
            getGetLidarTimelineQueryKey(activeProject),
          );
          return response?.status === 200
            ? [response.headers.get("ETag"), response.data.lidar_keyframe]
            : undefined;
        },
        refreshReviewLidar: () =>
          client.invalidateQueries({
            queryKey: getGetLidarTimelineQueryKey(activeProject),
            exact: true,
          }),
      });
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
    changeChatMessage,
    selectObject,
    store,
    activeProject,
    pose,
    drawnTrajectory,
    committedSuccessor,
    sharedPresentation,
    get,
    gl,
    pipeline,
    placementParent,
    appearancePresentation,
    appearanceMeshUrl,
  ]);
  return null;
}

const settings = createUserSettingsStore();
if (workspaceLidarFailure)
  settings.setState(({ userSettings }) => ({
    userSettings: { ...userSettings, loading: false, ready: true },
  }));
function ReviewScene() {
  useProjectUpdates(useProjectId(), shared || params.has("playbackOnly"));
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
      {trajectoryReview && <Slot name="project.root" />}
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
function GroupCommentScene() {
  useClearSceneSelectionOnEscape();
  return <ReviewScene />;
}
function Fixture() {
  const [activeProject, setProject] = useState(projectId);
  useLayoutEffect(() => {
    Object.assign(window, { switchReviewProject: setProject });
  }, []);
  const SettingsProvider = wheelSettings
    ? UserSettingsProvider
    : UserSettingsStoreProvider;
  return (
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ThemeProvider>
          <SettingsProvider store={settings}>
            <ProjectProviders key={activeProject} projectId={activeProject}>
              <SlotProvider
                features={[
                  anchors,
                  playback,
                  ...(params.has("wheel") ? [measurements] : []),
                  ...(placement ||
                  groupComments ||
                  trajectoryReview ||
                  anchorReview
                    ? [grid]
                    : []),
                  ...(trajectoryReview ? [cameraView, trajectory] : []),
                  ...(timelineReview
                    ? [speed, aim, orientation, depthOfField, lidar]
                    : []),
                  {
                    project: {
                      scene: [
                        SceneSkybox,
                        SceneModels,
                        ...(trajectoryReview ? [] : [CameraViewScene]),
                        FrameProbe,
                        ...(groupComments ? [GroupCommentProbe] : []),
                        ...(anchorReview ? [AnchorReviewProbe] : []),
                        ...(lidarSuccessor ? [LidarSubmissionProbe] : []),
                      ],
                    },
                  },
                ]}
              >
                {wheelSettings && (
                  <div
                    data-wheel-settings-fixture
                    className="absolute right-3 top-16 z-50 bg-white text-black p-2"
                  >
                    <Slot name="settings.editor" />
                  </div>
                )}
                {workspaceLidarFailure ? (
                  <ProjectWorkspace
                    projectId={activeProject}
                    commentEventsOrigin={null}
                  />
                ) : groupComments ? (
                  <GroupCommentScene />
                ) : (
                  <ReviewScene />
                )}
              </SlotProvider>
            </ProjectProviders>
          </SettingsProvider>
        </ThemeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
createRoot(document.getElementById("fixture")!).render(<Fixture />);
