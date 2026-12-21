"use client";
import { useProjectId } from "@camera-path/store";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

import {
  createSceneObject,
  deleteSceneObject,
  getGetProjectQueryKey,
  getListSceneObjectsQueryKey,
  updateSceneObject,
} from "@camera-path/api/client/generated/client";
import type {
  SceneObjectCreate,
  SceneObjectUpdate,
} from "@camera-path/types/api";
import { useEditorActions } from "../../actions-provider";

type Action =
  | { type: "add"; assetId: string; position?: [number, number, number] }
  | { type: "add-light"; light: NonNullable<SceneObjectCreate["light"]> }
  | { type: "add-skybox"; assetId: string }
  | { type: "remove"; cloudId: string }
  | { type: "update"; cloudId: string; changes: SceneObjectUpdate };

export function useSceneObjectActions(explicitProjectId?: string) {
  const projectId = useProjectId(explicitProjectId);
  const queryClient = useQueryClient();
  const actions = useEditorActions();
  return useSceneWriteMutation({
    onMutate: (action: Action) =>
      action.type === "add-light"
        ? actions.captureDeferredObjectSelection()
        : undefined,
    mutationFn: async (action: Action) => {
      if (action.type === "add")
        return createSceneObject(projectId, {
          library_asset_id: action.assetId,
          ...(action.position === undefined
            ? {}
            : { position: action.position }),
        });
      if (action.type === "add-skybox")
        return createSceneObject(projectId, {
          library_asset_id: action.assetId,
          skybox: true,
        });
      if (action.type === "remove")
        return deleteSceneObject(projectId, action.cloudId);
      if (action.type === "add-light")
        return createSceneObject(projectId, { light: action.light });
      return updateSceneObject(projectId, action.cloudId, action.changes);
    },
    onSuccess: (result, action, selection) => {
      if (action.type === "remove")
        actions.clearRemovedSceneObjects([action.cloudId]);
      if (action.type === "add-light" && result.status === 201)
        selection?.trySelect(result.data.id);
    },
    onSettled: async (_data, _error, _action, selection) => {
      selection?.release();
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: getListSceneObjectsQueryKey(projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: getGetProjectQueryKey(projectId),
        }),
      ]);
    },
  });
}
