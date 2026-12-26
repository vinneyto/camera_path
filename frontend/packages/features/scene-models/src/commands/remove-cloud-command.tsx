"use client";
import { useSceneObjectActionMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import { Command } from "@camera-path/commands";
import { useProjectId, useSceneInteraction } from "@camera-path/store";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";

export function RemoveCloudCommand() {
  const canEdit = useAuth().canEdit;
  const projectId = useProjectId();
  const projectClouds = useSceneModels(projectId);
  const actions = useSceneObjectActionMutation(projectId);
  const { groupPath } = useSceneInteraction();
  const objects = projectClouds.data?.data ?? [];
  const scope = createSceneGroupScope(objects, groupPath);
  const clouds = objects.filter(
    (object) =>
      !object.group &&
      !object.skybox &&
      !object.light &&
      scope.selectionId(object.id) === object.id,
  );
  if (!canEdit) return null;
  return (
    <Command
      id="scene-models.remove-cloud"
      label="Cloud: Remove"
      items={clouds.map((cloud, index) => ({
        id: cloud.id,
        label: `${cloud.name} · ${index + 1} · ${cloud.id.slice(0, 8)}`,
        searchText: cloud.id,
      }))}
      onSelectItem={(cloudId) => actions.mutate({ type: "remove", cloudId })}
      loading={projectClouds.isPending}
      error={projectClouds.error ? "Could not load project clouds." : undefined}
      emptyMessage="This project has no clouds yet."
      disabled={actions.isPending}
      actionError={actions.error?.message}
    />
  );
}
