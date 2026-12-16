"use client";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import { useSceneInteraction } from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { Layers } from "lucide-react";
import { AddSceneLightForm } from "./add-scene-light-form";
import { SceneObjectInspector } from "./scene-object-inspector";
import { SceneObjectTree } from "./scene-object-tree";
import { SkyboxAssetForm } from "./skybox-asset-form";

export function SceneObjectsPanel() {
  const { canEdit } = useAuth();
  const { selectedObjectId } = useSceneInteraction();
  const { selectObject } = useEditorActions();
  const models = useSceneModels();
  const objects = models.data?.data ?? [];
  const selected = objects.find((object) => object.id === selectedObjectId);
  const hasSkybox = objects.some((object) => object.skybox);
  const byParent = new Map<string | null, SceneObject[]>();
  for (const object of objects) {
    const children = byParent.get(object.parent_id);
    if (children) children.push(object);
    else byParent.set(object.parent_id, [object]);
  }

  return (
    <details className="relative">
      <summary
        aria-label="Scene objects"
        className="flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-md border bg-background px-2 text-xs font-medium max-md:size-11 max-md:justify-center max-md:rounded-full max-md:p-0 [&::-webkit-details-marker]:hidden"
      >
        <Layers className="size-3.5 max-md:size-4.5" aria-hidden />
        <span className="max-md:hidden">Scene objects</span>
      </summary>
      <section
        aria-label="Scene objects"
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
        {canEdit && models.isSuccess && <AddSceneLightForm />}
        <SceneObjectTree
          byParent={byParent}
          parentId={null}
          selectedId={selectedObjectId}
          onSelect={(object) =>
            selectObject({
              id: object.id,
              name:
                canEdit && !object.light && !object.skybox
                  ? object.name
                  : undefined,
            })
          }
        />
        {canEdit && models.isSuccess && (!hasSkybox || selected?.skybox) && (
          <SkyboxAssetForm
            key={
              selected?.skybox
                ? `${selected.id}:${selected.library_asset_id}`
                : "add-skybox"
            }
            skybox={selected?.skybox ? selected : undefined}
          />
        )}
        {selected && canEdit && !selected.skybox && (
          <SceneObjectInspector
            key={JSON.stringify([
              selected.id,
              selected.name,
              selected.parent_id,
              selected.visible,
              selected.scale,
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
