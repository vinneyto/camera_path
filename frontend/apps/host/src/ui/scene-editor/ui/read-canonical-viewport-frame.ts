import {
  getGetCompiledTrajectoryQueryKey,
  getGetLidarTimelineQueryKey,
  getGetProjectQueryKey,
  getListAnchorsQueryKey,
  getListSceneObjectsQueryKey,
  type getCompiledTrajectoryResponse,
  type getLidarTimelineResponse,
  type getProjectResponse,
  type listAnchorsResponse,
  type listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import type { QueryClient } from "@tanstack/react-query";
import { selectCanonicalViewportFrame } from "./select-canonical-viewport-frame";

// This action-time read is independent of the last committed React snapshot.
export function readCanonicalViewportFrame(
  client: QueryClient,
  projectId: string,
  includeAnchors = false,
  includeLidar = false,
) {
  return selectCanonicalViewportFrame({
    projectId,
    observedRevision: getLatestObservedProjectRevision(projectId),
    scene: client.getQueryState<listSceneObjectsResponse>(
      getListSceneObjectsQueryKey(projectId),
    ),
    metadata: client.getQueryState<getProjectResponse>(
      getGetProjectQueryKey(projectId),
    ),
    route: client.getQueryState<getCompiledTrajectoryResponse>(
      getGetCompiledTrajectoryQueryKey(projectId),
    ),
    anchorList: includeAnchors
      ? client.getQueryState<listAnchorsResponse>(
          getListAnchorsQueryKey(projectId),
        )
      : undefined,
    lidarRead: includeLidar
      ? client.getQueryState<getLidarTimelineResponse>(
          getGetLidarTimelineQueryKey(projectId),
        )
      : undefined,
  });
}
