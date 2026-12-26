"use client";

import {
  getGetProjectQueryKey,
  getListSceneObjectsQueryKey,
  groupSceneObjects,
  type listSceneObjectsResponseSuccess,
  ungroupSceneObjects,
} from "@camera-path/api/client/generated/client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import {
  useEditorStoreApi,
  useProjectId,
  useSceneInteraction,
} from "@camera-path/store";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { useEditorActions } from "../../actions-provider";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

type GroupAction =
  { type: "group"; ids: readonly string[] } | { type: "ungroup"; id: string };

export function useSceneGroupMutation(list?: listSceneObjectsResponseSuccess) {
  const projectId = useProjectId();
  const { editorSettingsAuth, canEdit } = useAuth();
  const authority = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    editorSettingsAuth.read,
  );
  const query = useQueryClient();
  const store = useEditorStoreApi();
  const actions = useEditorActions();
  const sceneKey = getListSceneObjectsQueryKey(projectId);
  const { groupPath, selectedObjectId, additionalObjectIds } =
    useSceneInteraction();
  const etag = list?.headers.get("ETag");
  const decision = {
    projectId,
    list,
    groupPath,
    selectedObjectId,
    additionalObjectIds,
    etag: etag && /^"\d+"$/.test(etag) ? etag : null,
    canEdit,
    authority,
  };
  type Attempt = { action: GroupAction; shown: typeof decision };
  const mutation = useSceneWriteMutation({
    onMutate: ({ action }: Attempt) =>
      action.type === "group"
        ? actions.captureDeferredObjectSelection()
        : undefined,
    mutationFn: async ({ action, shown }: Attempt) => {
      if (
        !shown.canEdit ||
        shown.authority.kind !== "editor" ||
        editorSettingsAuth.read() !== shown.authority
      )
        throw new Error(
          "An active editor session is required to change groups.",
        );
      actions.assertSceneEditContext(null);
      const current = store.getState().sceneInteraction;
      if (
        shown.projectId !== projectId ||
        !shown.list ||
        !shown.etag ||
        query.getQueryData(sceneKey) !== shown.list ||
        current.groupPath !== shown.groupPath ||
        current.selectedTarget?.kind !== "object" ||
        current.selectedTarget.id !== shown.selectedObjectId ||
        current.additionalObjectIds !== shown.additionalObjectIds
      )
        throw new Error(
          "Scene selection or list changed; choose the hierarchy action again.",
        );

      // The exact rendered response owns membership and visibility (including
      // ancestors and unselected children), not the latest project cache.
      const scope = createSceneGroupScope(shown.list.data, shown.groupPath);
      const selectedIds = new Set([
        shown.selectedObjectId,
        ...shown.additionalObjectIds,
      ]);
      const selected = shown.list.data.filter(
        (row) =>
          selectedIds.has(row.id) &&
          row.project_id === shown.projectId &&
          scope.selectionId(row.id) === row.id,
      );
      if (
        scope.path !== shown.groupPath ||
        selected.length !== selectedIds.size
      )
        throw new Error("Scene selection is outside the active group scope.");

      const options = { headers: { "If-Match": shown.etag } };
      if (action.type === "ungroup") {
        if (
          selected.length !== 1 ||
          selected[0].id !== action.id ||
          !selected[0].group
        )
          throw new Error("Select one saved group to ungroup.");
        return ungroupSceneObjects(shown.projectId, action.id, options);
      }
      if (
        selected.length < 2 ||
        selected.length !== action.ids.length ||
        !selected.every(
          (row, i) =>
            row.id === action.ids[i] &&
            !row.skybox &&
            (!row.light || row.light.type === "point"),
        )
      )
        throw new Error(
          "Select at least two saved spatial objects in the current group scope.",
        );
      return groupSceneObjects(
        shown.projectId,
        { object_ids: [...action.ids] },
        options,
      );
    },
    onSettled: async (result, _error, { action, shown }, selection) => {
      try {
        await Promise.all([
          query.invalidateQueries({ queryKey: sceneKey }),
          query.invalidateQueries({
            queryKey: getGetProjectQueryKey(shown.projectId),
          }),
        ]);
        if (shown.authority !== editorSettingsAuth.read()) return;
        if (result?.status === 201) selection?.trySelect(result.data.id);
        if (result?.status === 204 && action.type === "ungroup")
          actions.clearRemovedSceneObjects([action.id]);
      } finally {
        selection?.release();
      }
    },
  });
  return {
    hasListRevision: decision.etag !== null,
    isPending: mutation.isPending,
    error: mutation.error,
    mutate: (action: GroupAction) =>
      mutation.mutate({ action, shown: decision }),
  };
}
