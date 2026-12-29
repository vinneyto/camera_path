import type {
  getCompiledTrajectoryResponse,
  getLidarTimelineResponse,
  getProjectResponse,
  listAnchorsResponse,
  listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import type { QueryState } from "@tanstack/react-query";
import { readViewportProject } from "./read-viewport-project";

type ViewportFrameInputs = {
  projectId: string;
  observedRevision: number;
  scene: QueryState<listSceneObjectsResponse> | undefined;
  metadata: QueryState<getProjectResponse> | undefined;
  route: QueryState<getCompiledTrajectoryResponse> | undefined;
  anchorList: QueryState<listAnchorsResponse> | undefined;
  lidarRead: QueryState<getLidarTimelineResponse> | undefined;
};

// A failed refetch may retain an older successful response. Only paired,
// successful query states at the latest observed revision authorize a draw.
export function selectCanonicalViewportFrame({
  projectId,
  observedRevision,
  scene,
  metadata,
  route,
  anchorList,
  lidarRead,
}: ViewportFrameInputs) {
  const lidar =
    lidarRead?.status === "success" &&
    lidarRead.data?.status === 200 &&
    lidarRead.data.data?.lidar_keyframe !== undefined
      ? lidarRead.data
      : undefined;
  const anchors =
    anchorList?.status === "success" &&
    anchorList.data?.status === 200 &&
    Array.isArray(anchorList.data.data)
      ? anchorList.data
      : undefined;
  const objects =
    scene?.status === "success" &&
    scene.data?.status === 200 &&
    Array.isArray(scene.data.data) &&
    scene.data.data.every(({ project_id }) => project_id === projectId)
      ? scene.data
      : undefined;
  const compiled =
    route?.status === "success" &&
    route.data?.status === 200 &&
    route.data.data?.project_id === projectId &&
    Array.isArray(route.data.data.position_segments)
      ? route.data
      : undefined;
  function readRevision(response?: { headers: Headers }) {
    const token = response?.headers.get("ETag");
    const revision = token && /^"(\d+)"$/.exec(token)?.[1];
    const value = revision ? Number(revision) : -1;
    return Number.isSafeInteger(value) && token === `"${value}"` ? value : -1;
  }
  const sceneRevision = readRevision(objects);
  const routeRevision = readRevision(compiled);
  const anchorRevision = readRevision(anchors);
  const project = readViewportProject(metadata, projectId);
  const projectRevision = project?.data.revision ?? -1;
  const lidarRevision = readRevision(lidar);
  const camera =
    routeRevision >= 0 && compiled?.data.revision === routeRevision
      ? compiled
      : undefined;
  const revision = Math.max(
    observedRevision,
    sceneRevision,
    projectRevision,
    camera ? routeRevision : -1,
    anchorRevision,
    lidarRevision,
  );
  return {
    revision,
    project: projectRevision === revision ? project : undefined,
    scene:
      sceneRevision >= 0 && sceneRevision === revision ? objects : undefined,
    // An empty 200 is a camera snapshot; missing or failed data is not.
    trajectory: routeRevision === revision ? camera?.data : undefined,
    anchors:
      anchorRevision >= 0 && anchorRevision === revision ? anchors : undefined,
    lidar: lidarRevision >= 0 && lidarRevision === revision ? lidar : undefined,
  };
}
