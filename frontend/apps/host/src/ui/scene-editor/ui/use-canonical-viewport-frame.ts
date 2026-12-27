import {
  useCompiledTrajectoryResource,
  useSceneModels,
} from "@camera-path/api/resources";
import { useProjectId } from "@camera-path/store";
import type {
  PendingScenePreview,
  SceneApplyHandoff,
  ScenePresentation,
  SceneReview,
} from "@camera-path/store/editor-store";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { readCanonicalViewportFrame } from "./read-canonical-viewport-frame";

export function useCanonicalViewportFrame({
  pixelRequest,
  handoff,
  pending,
  review,
  orbit,
}: {
  pixelRequest?: Readonly<{ requiresPresentation: boolean }>;
  handoff: SceneApplyHandoff | null;
  pending: PendingScenePreview | null;
  review: SceneReview | null;
  orbit: boolean;
}) {
  const sceneObjects = useSceneModels();
  const savedTrajectory = useCompiledTrajectoryResource();
  const client = useQueryClient();
  const projectId = useProjectId();
  const evidence = readCanonicalViewportFrame(client, projectId);
  const saved = savedTrajectory.data?.data;
  const { revision, scene, trajectory } = evidence;
  const etag = scene?.headers.get("ETag");
  const [lastCamera, setLastCamera] = useState<{
    etag: string;
    trajectory: NonNullable<typeof trajectory>;
  }>();
  if (
    !handoff &&
    etag &&
    trajectory &&
    (lastCamera?.etag !== etag || lastCamera.trajectory !== trajectory)
  )
    setLastCamera({ etag, trajectory });

  const heldTrajectory =
    handoff?.held.trajectory ??
    (handoff && lastCamera?.etag === handoff.base.etag
      ? lastCamera.trajectory
      : undefined);
  const successor = handoff?.successor;
  const successorHasCamera = !!(
    handoff?.held.trajectory ||
    successor?.trajectory ||
    heldTrajectory?.position_segments.length ||
    saved?.position_segments.length
  );
  const successorCurrent =
    !!successor &&
    pending?.presentation === successor &&
    etag === pending.etag &&
    (!successorHasCamera || !!trajectory);

  const [cameraRequest, setCameraRequest] = useState<object>();
  // Ordinary orbit annotations without a route need only the saved objects.
  // An explicit canonical request or a camera comparison cannot downgrade to
  // that path if a later error or discovery update retires the route.
  const captureHasCamera =
    !!pixelRequest &&
    (pixelRequest.requiresPresentation ||
      cameraRequest === pixelRequest ||
      !orbit ||
      !!pending?.presentation.trajectory ||
      !!saved?.position_segments.length ||
      (!!lastCamera?.trajectory.position_segments.length && !trajectory));
  if (cameraRequest !== (captureHasCamera ? pixelRequest : undefined))
    setCameraRequest(captureHasCamera ? pixelRequest : undefined);
  const objects = scene?.data;
  const capture = useMemo<ScenePresentation | undefined>(
    () =>
      pixelRequest &&
      !review &&
      !handoff &&
      scene &&
      (!captureHasCamera || trajectory)
        ? { objects: scene.data, trajectory }
        : undefined,
    [pixelRequest, review, handoff, scene, captureHasCamera, trajectory],
  );

  const demand = !review && (handoff ? successor : pixelRequest);
  const needsTrajectory = handoff ? successorHasCamera : captureHasCamera;
  const { refetch: refetchScene, fetchStatus: sceneFetch } = sceneObjects;
  const { refetch: refetchRoute, fetchStatus: routeFetch } = savedTrajectory;
  const attempts = useRef(
    new WeakMap<
      object,
      {
        revision: number;
        scene?: boolean;
        route?: boolean;
      }
    >(),
  );
  useEffect(() => {
    if (!demand) return;
    // A local write can update just one query. Attempt a catch-up read for
    // each lagging resource once per demand and revision. Never cancel an
    // ordinary read or use its fetching status as evidence of freshness.
    const previous = attempts.current.get(demand);
    const tried = previous?.revision === revision ? previous : { revision };
    attempts.current.set(demand, tried);
    if (!objects && sceneFetch === "idle" && !tried.scene) {
      tried.scene = true;
      void refetchScene({ cancelRefetch: false });
    }
    if (
      needsTrajectory &&
      !trajectory &&
      routeFetch === "idle" &&
      !tried.route
    ) {
      tried.route = true;
      void refetchRoute({ cancelRefetch: false });
    }
  }, [
    demand,
    revision,
    objects,
    trajectory,
    sceneFetch,
    routeFetch,
    refetchScene,
    refetchRoute,
    needsTrajectory,
  ]);

  // Check again at the actual draw/copy, not only at React render time. A
  // newer announcement or failed read can arrive before the GPU callback.
  function evidenceCurrent() {
    const current = readCanonicalViewportFrame(client, projectId);
    return current.scene === scene && current.trajectory === trajectory;
  }
  return {
    sceneObjects,
    savedTrajectory,
    capture,
    successorCurrent,
    evidenceCurrent,
    heldTrajectory: heldTrajectory as CompiledTrajectory | undefined,
    authoritativeTrajectory: trajectory as CompiledTrajectory | undefined,
  };
}
