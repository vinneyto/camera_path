"use client";
import { useProjectId } from "@camera-path/store";
import { useListSceneObjects } from "../client/generated/client";
export function useSceneModels(id?: string, enabled = true) {
  const query = useListSceneObjects(useProjectId(id), { query: { enabled } });
  return {
    ...query,
    data: query.data?.status === 200 ? query.data : undefined,
    error:
      query.error instanceof Error
        ? query.error
        : query.error
          ? new Error(String(query.error))
          : null,
  };
}
