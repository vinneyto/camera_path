"use client";

import {
  convertSceneMarker,
  type listAnchorsResponse,
  type listCommentPinsResponse,
} from "@camera-path/api/client/generated/client";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import { useEditorActions } from "../../actions-provider";
import {
  sceneMarkerConversionKey,
  type SceneMarkerConversion,
} from "./scene-marker-conversion";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

export function useConvertSceneMarker() {
  const projectId = useProjectId();
  const client = useQueryClient();
  const { closeDeletedDesktopComment } = useEditorActions();
  const anchors = projectKeys.anchors(projectId);
  const comments = projectKeys.commentPins(projectId);
  return useSceneWriteMutation({
    retry: false,
    mutationKey: sceneMarkerConversionKey(projectId),
    mutationFn: ({ request, revision }: SceneMarkerConversion) =>
      convertSceneMarker(projectId, request, {
        headers: { "If-Match": revision },
      }),
    onSuccess: async (result) => {
      if (result.status !== 200 || !result.data.marker) return;
      const { marker, applied_revision } = result.data;
      await Promise.all([
        client.cancelQueries({ queryKey: anchors, exact: true }),
        client.cancelQueries({ queryKey: comments, exact: true }),
      ]);
      if (getLatestObservedProjectRevision(projectId) !== applied_revision)
        return;
      // Swap the confirmed marker in both caches before asynchronous refresh.
      // A receipt for one marker is not a fresh snapshot of either full list.
      notifyManager.batch(() => {
        client.setQueryData<listAnchorsResponse>(anchors, (previous) => {
          if (previous?.status !== 200) return previous;
          const data = previous.data.filter(({ id }) => id !== marker.id);
          if ("surface_position" in marker) data.push(marker);
          return { ...previous, data };
        });
        client.setQueryData<listCommentPinsResponse>(comments, (previous) => {
          if (previous?.status !== 200) return previous;
          const data = previous.data.filter(({ id }) => id !== marker.id);
          if ("scene_object_id" in marker) data.push(marker);
          return { ...previous, data };
        });
      });
    },
    // A lost response can mean a committed swap. Refresh both sides without
    // resending the drop or inferring the destination from the local preview.
    onSettled: async (result, _error, { request }) => {
      await Promise.all([
        invalidateProjectResource(client, projectId, "anchors"),
        client.invalidateQueries({ queryKey: comments }),
        client.invalidateQueries({
          queryKey: projectKeys.commentThread(projectId, request.marker_id),
        }),
        client.invalidateQueries({ queryKey: projectKeys.detail(projectId) }),
      ]);
      // Close the converted thread before the pending framing snapshot expires.
      if (result?.status === 200 && request.destination === "anchor")
        closeDeletedDesktopComment(request.marker_id);
    },
  });
}
