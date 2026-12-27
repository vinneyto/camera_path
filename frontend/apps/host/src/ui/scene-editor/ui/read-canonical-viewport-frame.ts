import {
  getListSceneObjectsQueryKey,
  getGetCompiledTrajectoryQueryKey,
  getListAnchorsQueryKey,
  type getCompiledTrajectoryResponse,
  type listAnchorsResponse,
  type listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import type { QueryClient } from "@tanstack/react-query";
import { readViewportProject } from "./read-viewport-project";

// Read live query states: a failed refetch can retain a previous successful
// response, and an announcement can supersede both before either GET settles.
export function readCanonicalViewportFrame(
  client: QueryClient,
  projectId: string,
  includeAnchors = false,
) {
  const scene = client.getQueryState<listSceneObjectsResponse>(
    getListSceneObjectsQueryKey(projectId),
  );
  const route = client.getQueryState<getCompiledTrajectoryResponse>(
    getGetCompiledTrajectoryQueryKey(projectId),
  );
  const anchorList = includeAnchors
    ? client.getQueryState<listAnchorsResponse>(
        getListAnchorsQueryKey(projectId),
      )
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
  const project = readViewportProject(client, projectId);
  const projectRevision = project?.data.revision ?? -1;
  const camera =
    routeRevision >= 0 && compiled?.data.revision === routeRevision
      ? compiled
      : undefined;
  const revision = Math.max(
    getLatestObservedProjectRevision(projectId),
    sceneRevision,
    projectRevision,
    camera ? routeRevision : -1,
    anchorRevision,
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
  };
}
