"use client";
import { useProjectId } from "@camera-path/store";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";
import { useEditorActions } from "../../actions-provider";

import { projectApi } from "@camera-path/api/project";
import {
  getGetCompiledTrajectoryQueryKey,
  type getCompiledTrajectoryResponse,
} from "@camera-path/api/client/generated/client";

import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";

export function useClearTrajectory(explicitProjectId?: string) {
  const projectId = useProjectId(explicitProjectId);
  const queryClient = useQueryClient();
  const actions = useEditorActions();

  return useSceneWriteMutation({
    writeScope: "trajectory",
    mutationFn: () => projectApi.clearTrajectory(projectId),
    onSuccess: () => {
      actions.selectObject({ id: null, ifCurrentId: trajectoryObjectId });
      actions.hoverObject({ id: null, ifCurrentId: trajectoryObjectId });
      const current = queryClient.getQueryData<getCompiledTrajectoryResponse>(
        getGetCompiledTrajectoryQueryKey(projectId),
      );
      if (current?.status !== 200 || !current.data.timeline)
        actions.resetPlayback();
      actions.setCameraMode("orbit");
      return invalidateProjectResource(queryClient, projectId, "trajectory");
    },
    onError: () =>
      invalidateProjectResource(queryClient, projectId, "trajectory"),
  });
}
