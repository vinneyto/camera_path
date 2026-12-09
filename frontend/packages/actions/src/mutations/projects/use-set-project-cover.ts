"use client";

import { setProjectCover } from "@camera-path/api/client/generated/client";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useSetProjectCover(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (assetId: string | null) =>
      setProjectCover(projectId, { asset_id: assetId }),
    onSuccess: () => invalidateProjectResource(client, projectId, "all"),
  });
}
