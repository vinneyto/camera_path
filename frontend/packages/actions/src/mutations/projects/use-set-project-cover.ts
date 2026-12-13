"use client";

import {
  getGetProjectQueryKey,
  setProjectCover,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useSetProjectCover(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (assetId: string | null) =>
      setProjectCover(projectId, { asset_id: assetId }),
    onSuccess: (response) => {
      if (response.status === 200)
        client.setQueryData(getGetProjectQueryKey(projectId), response);
      return invalidateProjectResource(client, projectId, "all");
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409)
        return client.invalidateQueries({
          queryKey: getGetProjectQueryKey(projectId),
        });
    },
  });
}
