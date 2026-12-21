"use client";
import { Slot } from "@camera-path/slots";

import { useCompiledTrajectoryQuery } from "@camera-path/api/project";
import { useSceneModels } from "@camera-path/api/resources";
import { useEditorActions } from "@camera-path/actions";
import { useEditorTool, useUserSettings } from "@camera-path/store";
import { useSceneReview } from "@camera-path/store/use-scene-review";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import {
  SceneSurfaceProvider,
  useGaussianRenderingBackend,
  type SceneSurfaceBackground,
  type SceneSurfaceReady,
} from "@camera-path/scene-runtime/surface";
import { DEPTH_OF_FIELD_AUTOFOCUS_LAYER } from "@camera-path/render-pipeline";
import { SceneServicesProvider } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { SceneFrameCapture } from "@camera-path/scene-runtime/viewport/scene-frame-capture";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { TrajectoryPoseProvider } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { useCameraState, useProjectId } from "@camera-path/store";
import type { Vec3 } from "@camera-path/types/project";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { frameSurface } from "./frame-surface";
import { SceneHoverEffect } from "./scene-hover-effect";
import { SceneSelectEffect } from "./scene-select-effect";
import { SCENE_DIRECTIONAL_LIGHT_POSITION } from "../constants";
import { selectSceneLighting } from "../selectors/select-scene-lighting";
import { useSceneReviewLifetime } from "./use-scene-review-lifetime";
const PICK_LAYERS = [DEPTH_OF_FIELD_AUTOFOCUS_LAYER] as const;
const EMPTY_BOUNDS = {};
export function SceneContents({
  background,
  dark,
  bottomInset = 0,
  depthSupported = false,
}: {
  background: SceneSurfaceBackground;
  dark: boolean;
  bottomInset?: number;
  depthSupported?: boolean;
}) {
  const camera = useThree((s) => s.camera);
  const { orbitCamera, frameCapture } = useViewportServices();
  const lighting = selectSceneLighting(dark);
  const sceneObjects = useSceneModels();
  const review = useSceneReview();
  const pending = usePendingScenePreview();
  const { activeTool } = useEditorTool();
  const capturing = useSyncExternalStore(
    frameCapture.observePixelRequest,
    frameCapture.hasPixelRequest,
    () => false,
  );
  const { canEdit, userId } = useAuth();
  const virtual =
    canEdit &&
    !review &&
    !activeTool &&
    !capturing &&
    pending &&
    pending.presentation.objects !== sceneObjects.data?.data
      ? pending.presentation
      : undefined;
  const after = review?.after ?? virtual;
  const renderObjects =
    after?.objects ?? review?.snapshot?.base.objects ?? sceneObjects.data?.data;
  const hasCustomLighting = renderObjects?.some(
    (object) => object.visible && object.light,
  );
  const { gaussianDpr } = useUserSettings();
  const interactive = useCameraState().cameraMode === "orbit";
  useSceneReviewLifetime(canEdit, userId, depthSupported);
  const {
    recordSceneReviewFrame,
    invalidateSceneReviewFrame,
    setSceneReviewNotice,
    failPendingSceneAsset,
  } = useEditorActions();
  useLayoutEffect(() => {
    if (capturing && pending) invalidateSceneReviewFrame(pending.presentation);
  }, [capturing, pending, invalidateSceneReviewFrame]);
  const store = useEditorStoreApi();
  const query = useCompiledTrajectoryQuery(useProjectId());
  const trajectory = query.data ?? null;
  const [orbitTarget, setOrbitTarget] = useState<Vec3>([0, 0, 0]);
  const [bounds, setBounds] = useState<
    Record<string, SceneSurfaceReady["bounds"]>
  >({});
  const [reviewBounds, setReviewBounds] = useState<{
    stamp: ScenePresentation;
    values: typeof bounds;
  }>();
  if (reviewBounds && reviewBounds.stamp !== after) setReviewBounds(undefined);
  const [panoramaReady, setPanoramaReady] = useState<ScenePresentation>();
  if (panoramaReady && panoramaReady !== after) setPanoramaReady(undefined);
  const presentedBounds =
    reviewBounds?.stamp === after
      ? (reviewBounds?.values ?? EMPTY_BOUNDS)
      : EMPTY_BOUNDS;
  const afterAssetsReady =
    after &&
    after.objects.every((object) => {
      if (!object.visible || object.light) return true;
      if (object.skybox) return panoramaReady === after;
      for (let id = object.parent_id; id !== null;) {
        const parent = after.objects.find((candidate) => candidate.id === id);
        if (!parent?.visible) return true;
        id = parent.parent_id;
      }
      return Object.hasOwn(presentedBounds, object.id);
    });
  const [depthRequests, setDepthRequests] = useState<Record<string, boolean>>(
    {},
  );
  // Services are imperative registrations: stable identity prevents teardown on frame updates.
  const [reportBounds] = useState(
    () => (id: string, value: SceneSurfaceReady["bounds"] | null) =>
      setBounds((previous) => {
        const next = { ...previous };
        if (value) next[id] = value;
        else delete next[id];
        return next;
      }),
  );
  const [requestDepth] = useState(
    () => (id: string, enabled: boolean) =>
      setDepthRequests((previous) =>
        previous[id] === enabled ? previous : { ...previous, [id]: enabled },
      ),
  );
  const backend = useGaussianRenderingBackend(
    background,
    gaussianDpr,
    depthSupported && Object.values(depthRequests).some(Boolean),
    PICK_LAYERS,
  );
  const radius = Object.values(bounds).length
    ? Math.max(...Object.values(bounds).map((b) => b.radius))
    : null;
  return (
    <SceneSurfaceProvider backend={backend}>
      <SceneServicesProvider
        value={{
          backend,
          dark,
          interactive,
          canEdit: canEdit && !review,
          bottomInset,
          depthSupported,
          radius,
          surfaceBounds: bounds,
          renderObjects,
          reviewAfter: after,
          renderedSurfaceBounds: after ? presentedBounds : bounds,
          reportReviewBounds: (stamp, id, value) => {
            const state = store.getState();
            if (
              (state.sceneReview?.after ??
                state.pendingScenePreview?.presentation) !== stamp
            )
              return;
            if (!value) invalidateSceneReviewFrame(stamp);
            setReviewBounds((previous) => {
              const values =
                previous?.stamp === stamp ? { ...previous.values } : {};
              if (value) values[id] = value;
              else delete values[id];
              return { stamp, values };
            });
          },
          failReview: (stamp, error, object) => {
            const active = store.getState().sceneReview?.after;
            if (active && active === stamp)
              setSceneReviewNotice(active.intent, error.message);
            else if (object) failPendingSceneAsset(stamp, object);
          },
          reportReviewPanorama: (stamp) => {
            const state = store.getState();
            if (
              (state.sceneReview?.after ??
                state.pendingScenePreview?.presentation) === stamp
            )
              setPanoramaReady(stamp);
          },
          orbitTarget,
          setOrbitTarget,
          reportBounds,
          requestDepth,
          frame: (bounds) => {
            // Like starting an orbit gesture, an explicit programmatic pose
            // takes precedence over late arrival of initial asset bounds.
            if (!orbitCamera.manuallyPositioned)
              frameSurface(camera, bounds, setOrbitTarget);
          },
        }}
      >
        <TrajectoryPoseProvider trajectory={trajectory}>
          <SceneFrameCapture
            after={after}
            onReviewFrame={(stamp) =>
              recordSceneReviewFrame(
                stamp,
                stamp === after && !!afterAssetsReady,
              )
            }
          />
          <SceneHoverEffect />
          <SceneSelectEffect />
          <Slot name="project.scene" />
          {!hasCustomLighting && (
            <>
              <ambientLight intensity={lighting.ambient} />
              {/* Legacy project meshes did not cast or receive shadows. */}
              <directionalLight
                intensity={lighting.directional}
                position={SCENE_DIRECTIONAL_LIGHT_POSITION}
              />
            </>
          )}
        </TrajectoryPoseProvider>
      </SceneServicesProvider>
    </SceneSurfaceProvider>
  );
}
