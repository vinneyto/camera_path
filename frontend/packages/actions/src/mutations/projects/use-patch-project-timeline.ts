"use client";
import { patchProjectTimeline } from "@camera-path/api/client/generated/client";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { useProjectId } from "@camera-path/store";
import type { ProjectTimelinePatch } from "@camera-path/types/api";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

export function usePatchProjectTimeline() {
  const projectId = useProjectId();
  const client = useQueryClient();
  return useSceneWriteMutation({
    writeScope: "trajectory",
    mutationFn: ({
      revision,
      patch,
    }: {
      revision: number;
      patch: ProjectTimelinePatch;
    }) =>
      patchProjectTimeline(projectId, patch, {
        headers: { "If-Match": `"${revision}"` },
      }),
    onSettled: () => invalidateProjectResource(client, projectId, "all"),
  });
}
