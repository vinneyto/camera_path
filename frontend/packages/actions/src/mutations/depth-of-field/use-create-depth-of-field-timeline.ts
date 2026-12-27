"use client";
import { createDepthOfFieldTimeline } from "@camera-path/api/client/generated/client";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { useProjectId } from "@camera-path/store";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

export function useCreateDepthOfFieldTimeline(explicitProjectId?: string) {
  const projectId = useProjectId(explicitProjectId);
  const queryClient = useQueryClient();
  return useSceneWriteMutation({
    writeScope: "trajectory",
    mutationFn: async () => {
      const response = await createDepthOfFieldTimeline(projectId);
      if (response.status !== 200)
        throw new Error("Could not create depth-of-field timeline");
    },
    onSettled: () =>
      invalidateProjectResource(queryClient, projectId, "depthOfField"),
  });
}
