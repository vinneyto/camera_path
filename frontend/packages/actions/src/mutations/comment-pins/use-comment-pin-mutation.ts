"use client";

import {
  createCommentPin,
  deleteCommentPin,
  getGetProjectQueryKey,
  getGetCommentThreadQueryKey,
  getListCommentPinsQueryKey,
  type listCommentPinsResponse,
  updateCommentPin,
} from "@camera-path/api/client/generated/client";
import { useProjectId } from "@camera-path/store";
import type { Vec3 } from "@camera-path/types/project";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

type Change =
  | {
      kind: "create";
      position: Vec3;
      text: string;
      sceneObjectId: string | null;
    }
  | { kind: "update"; id: string; text: string }
  | { kind: "delete"; id: string };

export function useCommentPinMutation(options?: {
  onDeleteConfirmed: (pinId: string) => void;
}) {
  const projectId = useProjectId();
  const queryClient = useQueryClient();
  const pinsKey = getListCommentPinsQueryKey(projectId);
  return useSceneWriteMutation({
    mutationFn: async (change: Change) => {
      switch (change.kind) {
        case "create":
          return createCommentPin(projectId, {
            position: change.position,
            scene_object_id: change.sceneObjectId,
            text: change.text,
          });
        case "update":
          return updateCommentPin(projectId, change.id, { text: change.text });
        case "delete":
          return deleteCommentPin(projectId, change.id);
      }
    },
    onSuccess: async (result, change) => {
      if (!options || change.kind !== "delete" || result.status !== 204) return;
      // Keep a confirmed deletion visible even if the list refresh fails.
      await queryClient.cancelQueries({ queryKey: pinsKey, exact: true });
      queryClient.setQueryData<listCommentPinsResponse>(pinsKey, (previous) =>
        previous?.status === 200
          ? {
              ...previous,
              data: previous.data.filter(({ id }) => id !== change.id),
            }
          : previous,
      );
      options.onDeleteConfirmed(change.id);
    },
    onSettled: (_result, _error, change) => {
      const refresh = Promise.all([
        queryClient.invalidateQueries({
          queryKey: pinsKey,
        }),
        queryClient.invalidateQueries({
          queryKey: getGetProjectQueryKey(projectId),
        }),
        ...(change.kind === "update"
          ? [
              queryClient.invalidateQueries({
                queryKey: getGetCommentThreadQueryKey(projectId, change.id),
                exact: true,
              }),
            ]
          : []),
      ]);
      // Immediate desktop feedback follows the DELETE, not the later reads.
      if (!options || change.kind !== "delete") return refresh;
    },
  });
}
