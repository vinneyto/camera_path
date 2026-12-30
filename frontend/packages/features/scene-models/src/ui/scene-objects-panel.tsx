"use client";
import { useEditorActions, useSceneGroupMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
  useSceneInteraction,
  useSceneReviewActive,
} from "@camera-path/store";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { Button } from "@camera-path/ui-kit";
import { Layers, SlidersHorizontal } from "lucide-react";
import { AddSceneLightForm } from "./add-scene-light-form";
import { SceneObjectInspector } from "./scene-object-inspector";
import { SceneObjectTree } from "./scene-object-tree";
import { sceneObjectsByParent } from "./scene-objects-by-parent";
import { SkyboxAssetForm } from "./skybox-asset-form";

export function SceneObjectsPanel({
  settings = false,
  menuName,
}: { settings?: boolean; menuName?: string } = {}) {
  const { canEdit } = useAuth();
  const { selectedObjectId, additionalObjectIds, groupPath } =
    useSceneInteraction();
  const {
    selectObject,
    toggleSceneObjectSelection,
    enterSceneGroup,
    exitSceneGroup,
  } = useEditorActions();
  const review = useSceneReviewActive();
  const { activeTool } = useEditorTool();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const models = useSceneModels();
  const groupMutation = useSceneGroupMutation(models.data);
  const objects = models.data?.data ?? [];
  const scope = createSceneGroupScope(objects, groupPath);
  const active = objects.find((object) => object.id === scope.activeGroupId);
  const selectedIds = new Set([selectedObjectId, ...additionalObjectIds]);
  const selectedRows = objects.filter(
    (object) =>
      selectedIds.has(object.id) && scope.selectionId(object.id) === object.id,
  );
  const selected = selectedRows.length === 1 ? selectedRows[0] : undefined;
  const canFocus = !review && !activeTool && !playing && cameraMode === "orbit";
  const canWriteHierarchy =
    canFocus && groupMutation.hasListRevision && !groupMutation.isPending;
  const canGroup =
    selectedRows.length >= 2 &&
    selectedRows.every(
      (object) =>
        !object.skybox && (!object.light || object.light.type === "point"),
    );
  const hasSkybox = objects.some((object) => object.skybox);
  const label = settings ? "Scene object settings" : "Scene objects";
  const Icon = settings ? SlidersHorizontal : Layers;

  return (
    <details className="relative" name={menuName}>
      <summary
        aria-label={label}
        title={settings ? label : undefined}
        className="flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-md border bg-background px-2 text-xs font-medium max-md:size-11 max-md:justify-center max-md:rounded-full max-md:p-0 [&::-webkit-details-marker]:hidden"
      >
        <Icon className="size-3.5 max-md:size-4.5" aria-hidden />
        {!settings && <span className="max-md:hidden">Scene objects</span>}
      </summary>
      <section
        aria-label={label}
        className="absolute right-0 top-full mt-2 max-h-[min(65vh,28rem)] w-64 overflow-auto rounded-md border bg-background p-3 text-xs shadow-lg max-md:right-full max-md:top-0 max-md:mt-0 max-md:mr-2 max-md:max-w-[calc(100vw-5rem)]"
      >
        {models.isPending && (
          <p className="text-muted-foreground">Loading objects…</p>
        )}
        {models.error && (
          <p role="alert" className="text-destructive">
            Could not load scene objects.
          </p>
        )}
        {models.isSuccess && objects.length === 0 && (
          <p className="text-muted-foreground">No scene objects.</p>
        )}
        {canEdit && !review && models.isSuccess && <AddSceneLightForm />}
        {active && (
          <div className="mb-2 flex items-center justify-between gap-1">
            <span className="truncate" title={active.name}>
              Inside {active.name}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={!canFocus}
              onClick={exitSceneGroup}
            >
              Exit group
            </Button>
          </div>
        )}
        {!settings && (
          <SceneObjectTree
            byParent={sceneObjectsByParent(objects)}
            parentId={null}
            selectedIds={new Set(selectedRows.map((object) => object.id))}
            inScope={(id) => !review && scope.selectionId(id) !== null}
            onEnter={(object) =>
              canFocus &&
              scope.selectionId(object.id) === object.id &&
              enterSceneGroup(object.id, objects)
            }
            onSelect={(object, additive) => {
              const id = scope.selectionId(object.id);
              if (id === null) return;
              if (additive && canEdit && canFocus) {
                toggleSceneObjectSelection(id);
                return;
              }
              const row = objects.find((item) => item.id === id);
              if (!row) return;
              selectObject({
                id,
                name:
                  canEdit && !row.light && !row.skybox ? row.name : undefined,
              });
            }}
          />
        )}
        {(selected?.group || (canEdit && canGroup)) && !review && (
          <div className="mt-2 flex flex-wrap gap-1">
            {selected?.group && (
              <Button
                size="sm"
                variant="outline"
                disabled={!canFocus}
                onClick={() => enterSceneGroup(selected.id, objects)}
              >
                Enter group
              </Button>
            )}
            {canEdit && selected?.group && (
              <Button
                size="sm"
                variant="outline"
                disabled={!canWriteHierarchy}
                onClick={() =>
                  groupMutation.mutate({ type: "ungroup", id: selected.id })
                }
              >
                Ungroup
              </Button>
            )}
            {canEdit && canGroup && (
              <Button
                size="sm"
                variant="outline"
                disabled={!canWriteHierarchy}
                onClick={() =>
                  groupMutation.mutate({
                    type: "group",
                    ids: selectedRows.map((object) => object.id),
                  })
                }
              >
                Group
              </Button>
            )}
          </div>
        )}
        {groupMutation.error && (
          <p role="alert" className="mt-2 text-destructive">
            {groupMutation.error.message}
          </p>
        )}
        {canEdit &&
          !review &&
          models.isSuccess &&
          (!hasSkybox || selected?.skybox) && (
            <SkyboxAssetForm
              key={
                selected?.skybox
                  ? `${selected.id}:${selected.library_asset_id}`
                  : "add-skybox"
              }
              skybox={selected?.skybox ? selected : undefined}
            />
          )}
        {selected && canEdit && !review && !activeTool && !selected.skybox && (
          <SceneObjectInspector
            key={JSON.stringify([
              selected.id,
              selected.name,
              selected.parent_id,
              selected.visible,
              selected.scale,
              selected.local_matrix,
              selected.light,
              selected.light?.type === "point" ? selected.position : null,
            ])}
            object={selected}
            objects={objects}
          />
        )}
      </section>
    </details>
  );
}
