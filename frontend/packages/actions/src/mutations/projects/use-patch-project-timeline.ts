"use client";
import { patchProjectTimeline } from "@camera-path/api/client/generated/client";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { readProjectTimelineCapability } from "@camera-path/api/project/read-project-timeline-capability";
import { projectTimelineCapabilityKey } from "@camera-path/api/project/use-project-timeline-capability";
import { useProjectId } from "@camera-path/store";
import type { ProjectTimelinePatch } from "@camera-path/types/api";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

export function usePatchProjectTimeline() {
  const projectId = useProjectId();
  const client = useQueryClient();
  return useSceneWriteMutation({
    writeScope: "trajectory",
    mutationFn: async (
      { revision, patch }: { revision: number; patch: ProjectTimelinePatch },
      _context,
      assertAllowed,
    ) => {
      const supported = await readProjectTimelineCapability();
      assertAllowed();
      if (!supported) {
        client.setQueryData(projectTimelineCapabilityKey, false);
        throw new Error(
          "This API does not support seconds timeline authoring.",
        );
      }
      return patchProjectTimeline(projectId, patch, {
        headers: { "If-Match": `"${revision}"` },
      });
    },
    onSettled: () => invalidateProjectResource(client, projectId, "all"),
  });
}
