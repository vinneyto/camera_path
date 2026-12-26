"use client";

import {
  getGetProjectQueryKey,
  getListSceneObjectsQueryKey,
  groupSceneObjects,
  ungroupSceneObjects,
} from "@camera-path/api/client/generated/client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useProjectId } from "@camera-path/store";
import { useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { useEditorActions } from "../../actions-provider";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

type GroupAction =
  | { type: "group"; ids: readonly string[]; name?: string }
  | { type: "ungroup"; id: string };

export function useSceneGroupMutation() {
  const projectId = useProjectId();
  const { editorSettingsAuth, canEdit } = useAuth();
  const authority = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    editorSettingsAuth.read,
  );
  const query = useQueryClient();
  const actions = useEditorActions();
  const sceneKey = getListSceneObjectsQueryKey(projectId);
  return useSceneWriteMutation({
    onMutate: (action: GroupAction) =>
      action.type === "group"
        ? actions.captureDeferredObjectSelection()
        : undefined,
    mutationFn: async (action: GroupAction) => {
      if (
        !canEdit ||
        authority.kind !== "editor" ||
        editorSettingsAuth.read() !== authority
      )
        throw new Error(
          "An active editor session is required to change groups.",
        );
      actions.assertSceneEditContext(null);
      if (action.type === "ungroup")
        return ungroupSceneObjects(projectId, action.id);
      const object_ids = [...new Set(action.ids)];
      if (object_ids.length < 2)
        throw new Error("Select at least two scene objects.");
      return groupSceneObjects(projectId, {
        object_ids,
        ...(action.name && { name: action.name }),
      });
    },
    onSettled: async (result, _error, action, selection) => {
      try {
        await Promise.all([
          query.invalidateQueries({ queryKey: sceneKey }),
          query.invalidateQueries({
            queryKey: getGetProjectQueryKey(projectId),
          }),
        ]);
        if (result?.status === 201 && authority === editorSettingsAuth.read())
          selection?.trySelect(result.data.id);
        if (result?.status === 204 && action.type === "ungroup")
          actions.clearRemovedSceneObjects([action.id]);
      } finally {
        selection?.release();
      }
    },
  });
}
