import {
  getGetCompiledTrajectoryQueryKey,
  getGetLidarTimelineQueryKey,
  getGetProjectQueryKey,
  getListAnchorsQueryKey,
  getListSceneObjectsQueryKey,
  useGetProject,
  useListAnchors,
  type getCompiledTrajectoryResponse,
  type getLidarTimelineResponse,
  type getProjectResponse,
  type listAnchorsResponse,
  type listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import {
  getLatestObservedProjectRevision,
  observeProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import {
  useCompiledTrajectoryResource,
  useSceneModels,
} from "@camera-path/api/resources";
import { useLidarTimelineQuery } from "@camera-path/api/resources/use-lidar-timeline-query";
import { useProjectId } from "@camera-path/store";
import type {
  PendingScenePreview,
  SceneApplyHandoff,
  ScenePresentation,
  SceneReview,
  SceneReviewBase,
} from "@camera-path/store/editor-store";
import type { ScenePixelRequest } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { readCanonicalViewportFrame } from "./read-canonical-viewport-frame";
import { selectCanonicalViewportFrame } from "./select-canonical-viewport-frame";
import { useViewportQueryState } from "./use-viewport-query-state";

export function useCanonicalViewportFrame({
  pixelRequest,
  handoff,
  pending,
  review,
  orbit,
}: {
  pixelRequest?: ScenePixelRequest;
  handoff: SceneApplyHandoff | null;
  pending: PendingScenePreview | null;
  review: SceneReview | null;
  orbit: boolean;
}) {
  const sceneObjects = useSceneModels();
  const savedTrajectory = useCompiledTrajectoryResource();
  const client = useQueryClient();
  const projectId = useProjectId();
  const projectQuery = useGetProject(projectId, {
    query: { notifyOnChangeProps: ["status", "data", "fetchStatus"] },
  });
  const successor = handoff?.successor;
  const needsAnchors = handoff?.heldAnchors !== undefined;
  // Only granular trajectory projections carry an explicit LiDAR envelope.
  const needsLidar = !!(
    handoff?.heldTrajectory?.lidar_timeline ||
    successor?.trajectory?.lidar_timeline
  );
  const anchorList = useListAnchors(projectId, {
    query: {
      enabled: needsAnchors && !!successor,
      // The scheduler reads live query evidence; even an error retaining the
      // same data must retire the React-side candidate.
      notifyOnChangeProps: ["status", "data", "fetchStatus"],
    },
  });
  const lidarRead = useLidarTimelineQuery(projectId, {
    enabled: needsLidar && !!successor,
    notifyOnChangeProps: ["status", "data", "fetchStatus"],
  });
  const sceneState = useViewportQueryState<listSceneObjectsResponse>(
    client,
    getListSceneObjectsQueryKey(projectId),
  );
  const metadataState = useViewportQueryState<getProjectResponse>(
    client,
    getGetProjectQueryKey(projectId),
  );
  const routeState = useViewportQueryState<getCompiledTrajectoryResponse>(
    client,
    getGetCompiledTrajectoryQueryKey(projectId),
  );
  const anchorsState = useViewportQueryState<listAnchorsResponse>(
    client,
    needsAnchors ? getListAnchorsQueryKey(projectId) : undefined,
  );
  const lidarState = useViewportQueryState<getLidarTimelineResponse>(
    client,
    needsLidar ? getGetLidarTimelineQueryKey(projectId) : undefined,
  );
  const subscribeRevision = useCallback(
    (listener: () => void) => observeProjectRevision(projectId, listener),
    [projectId],
  );
  const readRevision = () => getLatestObservedProjectRevision(projectId);
  const observedRevision = useSyncExternalStore(
    subscribeRevision,
    readRevision,
    readRevision,
  );
  // Pass immutable cache snapshots to the selector. A stable QueryClient
  // is not a render dependency for a scene or metadata response arriving late.
  const evidence = selectCanonicalViewportFrame({
    projectId,
    observedRevision,
    scene: sceneState,
    metadata: metadataState,
    route: routeState,
    anchorList: anchorsState,
    lidarRead: lidarState,
  });
  const saved = savedTrajectory.data?.data;
  const { revision, scene, trajectory, anchors, lidar, project } = evidence;
  const etag = scene?.headers.get("ETag");
  const [lastPairedCamera, setLastPairedCamera] = useState<typeof trajectory>();
  if (!handoff && etag && trajectory && lastPairedCamera !== trajectory)
    setLastPairedCamera(trajectory);
  const [lastPairedTrajectory, setLastPairedTrajectory] =
    useState<typeof trajectory>();
  // Held visibility requires a complete canonical base, not the earlier
  // scene/route pair used to keep capture from downgrading while reads lag.
  if (
    !handoff &&
    etag &&
    project &&
    trajectory &&
    lastPairedTrajectory !== trajectory
  )
    setLastPairedTrajectory(trajectory);
  const successorHasCamera = !!(
    handoff?.held.trajectory ||
    successor?.trajectory ||
    handoff?.heldTrajectory?.timeline ||
    handoff?.heldTrajectory?.position_segments.length ||
    saved?.timeline ||
    saved?.position_segments.length
  );
  const successorCurrent =
    !!successor &&
    pending?.presentation === successor &&
    etag === pending.etag &&
    !!project &&
    (!needsAnchors || !!anchors) &&
    (!needsLidar || !!lidar) &&
    (!successorHasCamera || !!trajectory);

  const [cameraRequest, setCameraRequest] = useState<object>();
  const comparison = pixelRequest?.comment?.presentation;
  // Ordinary orbit annotations without a route need only the saved objects.
  // An explicit canonical request or a camera comparison cannot downgrade to
  // that path if a later error or discovery update retires the route.
  const captureHasCamera =
    !!pixelRequest &&
    !comparison?.trajectory &&
    (pixelRequest.requiresPresentation ||
      cameraRequest === pixelRequest ||
      !orbit ||
      !!pending?.presentation.trajectory ||
      !!saved?.timeline ||
      !!saved?.position_segments.length ||
      (!!(
        lastPairedCamera?.timeline || lastPairedCamera?.position_segments.length
      ) &&
        !trajectory));
  if (cameraRequest !== (captureHasCamera ? pixelRequest : undefined))
    setCameraRequest(captureHasCamera ? pixelRequest : undefined);
  const objects = scene?.data;
  // Pair the scene's renewable URLs with project metadata at the same
  // revision. Keep this transport sample separate from frame presentations.
  const canonicalBase = useMemo<SceneReviewBase | undefined>(
    () =>
      objects && etag && project
        ? { objects, etag, appearance: project.data.viewport_appearance }
        : undefined,
    [objects, etag, project],
  );
  const capture = useMemo<ScenePresentation | undefined>(
    () =>
      pixelRequest &&
      !comparison &&
      !review &&
      !handoff &&
      scene &&
      project &&
      (!captureHasCamera || trajectory)
        ? {
            objects: scene.data,
            trajectory,
            appearance: project.data.viewport_appearance,
          }
        : undefined,
    [
      pixelRequest,
      comparison,
      review,
      handoff,
      scene,
      project,
      captureHasCamera,
      trajectory,
    ],
  );

  const demand = !review && (handoff ? successor : pixelRequest);
  const needsTrajectory = handoff ? successorHasCamera : captureHasCamera;
  const { refetch: refetchScene, fetchStatus: sceneFetch } = sceneObjects;
  const { refetch: refetchRoute, fetchStatus: routeFetch } = savedTrajectory;
  const { refetch: refetchAnchors, fetchStatus: anchorFetch } = anchorList;
  const { refetch: refetchProject, fetchStatus: projectFetch } = projectQuery;
  const { refetch: refetchLidar, fetchStatus: lidarFetch } = lidarRead;
  const attempts = useRef(
    new WeakMap<
      object,
      {
        revision: number;
        scene?: boolean;
        route?: boolean;
        anchors?: boolean;
        project?: boolean;
        lidar?: boolean;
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
    if (!project && projectFetch === "idle" && !tried.project) {
      tried.project = true;
      void refetchProject({ cancelRefetch: false });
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
    if (needsAnchors && !anchors && anchorFetch === "idle" && !tried.anchors) {
      tried.anchors = true;
      void refetchAnchors({ cancelRefetch: false });
    }
    if (needsLidar && !lidar && lidarFetch === "idle" && !tried.lidar) {
      tried.lidar = true;
      void refetchLidar({ cancelRefetch: false });
    }
  }, [
    demand,
    revision,
    objects,
    trajectory,
    anchors,
    lidar,
    sceneFetch,
    routeFetch,
    refetchScene,
    refetchRoute,
    project,
    projectFetch,
    refetchProject,
    needsTrajectory,
    needsAnchors,
    anchorFetch,
    refetchAnchors,
    needsLidar,
    lidarFetch,
    refetchLidar,
  ]);

  // Check again at the actual draw/copy, not only at React render time. A
  // newer announcement or failed read can arrive before the GPU callback.
  function evidenceCurrent() {
    const current = readCanonicalViewportFrame(
      client,
      projectId,
      needsAnchors,
      needsLidar,
    );
    return (
      current.scene === scene &&
      current.project === project &&
      current.trajectory === trajectory &&
      current.anchors === anchors &&
      current.lidar === lidar
    );
  }
  return {
    sceneObjects,
    canonicalBase,
    savedAppearance:
      projectQuery.data?.status === 200 &&
      projectQuery.data.data.id === projectId
        ? projectQuery.data.data.viewport_appearance
        : undefined,
    savedTrajectory,
    capture,
    successorCurrent,
    evidenceCurrent,
    captureHasCamera,
    authoritativeTrajectory: trajectory as CompiledTrajectory | undefined,
    lastPairedTrajectory,
    authoritativeAnchors: anchors,
    authoritativeLidar: lidar,
  };
}
