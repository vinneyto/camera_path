import type { getProjectResponse } from "@camera-path/api/client/generated/client";
import type { QueryState } from "@tanstack/react-query";

/** A successful project metadata snapshot, not retained data from a failed read. */
export function readViewportProject(
  query: QueryState<getProjectResponse> | undefined,
  projectId: string,
) {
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
