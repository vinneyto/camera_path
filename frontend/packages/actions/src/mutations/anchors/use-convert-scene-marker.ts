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
import type {
  CollapseAnchorMarker,
  RaiseCommentMarker,
} from "@camera-path/types/api";
import {
  notifyManager,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

export function useConvertSceneMarker() {
  const projectId = useProjectId();
  const client = useQueryClient();
  const anchors = projectKeys.anchors(projectId);
  const comments = projectKeys.commentPins(projectId);
  return useMutation({
    retry: false,
    mutationFn: ({
      request,
      revision,
    }: {
      request: CollapseAnchorMarker | RaiseCommentMarker;
      revision: string;
    }) =>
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
    onSettled: async (_result, _error, { request }) => {
      await Promise.all([
        invalidateProjectResource(client, projectId, "anchors"),
        client.invalidateQueries({ queryKey: comments }),
        client.invalidateQueries({
          queryKey: projectKeys.commentThread(projectId, request.marker_id),
        }),
        client.invalidateQueries({ queryKey: projectKeys.detail(projectId) }),
      ]);
    },
  });
}
