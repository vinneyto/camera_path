"use client";

import {
  createCommentPin,
  deleteCommentPin,
  getGetProjectQueryKey,
  getListCommentPinsQueryKey,
  updateCommentPin,
} from "@camera-path/api/client/generated/client";
import { useProjectId } from "@camera-path/store";
import type { Vec3 } from "@camera-path/types/project";
import { useMutation, useQueryClient } from "@tanstack/react-query";

type Change =
  | { kind: "create"; position: Vec3; text: string }
  | { kind: "update"; id: string; text: string }
  | { kind: "delete"; id: string };

export function useCommentPinMutation() {
  const projectId = useProjectId();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (change: Change) => {
      switch (change.kind) {
        case "create":
          return createCommentPin(projectId, {
            position: change.position,
            text: change.text,
          });
        case "update":
          return updateCommentPin(projectId, change.id, { text: change.text });
        case "delete":
          return deleteCommentPin(projectId, change.id);
      }
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: getListCommentPinsQueryKey(projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: getGetProjectQueryKey(projectId),
        }),
      ]);
    },
  });
}
