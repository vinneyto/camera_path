import {
  getGetProjectQueryKey,
  type getProjectResponse,
} from "@camera-path/api/client/generated/client";
import type { QueryClient } from "@tanstack/react-query";

/** A successful project metadata snapshot, not retained data from a failed read. */
export function readViewportProject(client: QueryClient, projectId: string) {
  const query = client.getQueryState<getProjectResponse>(
    getGetProjectQueryKey(projectId),
  );
  const response = query?.data;
  if (
    query?.status === "success" &&
    response?.status === 200 &&
    response.data.id === projectId &&
    Number.isSafeInteger(response.data.revision) &&
    response.data.revision >= 0 &&
    response.headers.get("ETag") === `"${response.data.revision}"`
  )
    return response;
}
