"use client";

import {
  useEditorActions,
  useSceneObjectActionMutation,
} from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
  useSceneInteraction,
  useSceneReviewActive,
} from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import {
  Button,
  ContextMenu,
  Input,
  type ContextMenuPosition,
} from "@camera-path/ui-kit";
import { Layers, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { filterSceneObjectHierarchy } from "./filter-scene-object-hierarchy";
import { SceneObjectTree } from "./scene-object-tree";
import { sceneObjectsByParent } from "./scene-objects-by-parent";

export function DesktopSceneObjectsCard({ menuName }: { menuName: string }) {
  const { canEdit } = useAuth();
  const { selectedObjectId, additionalObjectIds, groupPath } =
    useSceneInteraction();
  const { selectObject, toggleSceneObjectSelection, enterSceneGroup } =
    useEditorActions();
  const { activeTool } = useEditorTool();
  const { playing } = usePlaybackState();
  const { cameraMode } = useCameraState();
  const review = useSceneReviewActive();
  const canFocus = !review && !activeTool && !playing && cameraMode === "orbit";
  const models = useSceneModels();
  const deletion = useSceneObjectActionMutation();
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<{
    id: string;
    position: ContextMenuPosition;
  } | null>(null);
  const objects = models.data?.data ?? [];
  const byId = new Map(objects.map((object) => [object.id, object]));
  const byParent = sceneObjectsByParent(objects);
  const scope = createSceneGroupScope(objects, groupPath);
  const search = query.trim().toLowerCase();
  const filtered = search
    ? sceneObjectsByParent(filterSceneObjectHierarchy(byId, search))
    : byParent;
  const selectedIds = new Set(additionalObjectIds);
  if (selectedObjectId !== null) selectedIds.add(selectedObjectId);
  const menuObject = menu && canEdit && !review ? byId.get(menu.id) : undefined;
  const hasChildren = menuObject ? byParent.has(menuObject.id) : false;

  function selectRow(object: SceneObject, additive: boolean) {
    if (scope.selectionId(object.id) === object.id) {
      if (additive && canEdit && canFocus) {
        toggleSceneObjectSelection(object.id);
        return;
      }
    }
    const parents: string[] = [];
    let remaining = byId.size;
    for (let id = object.parent_id; id !== null;) {
      const parent = byId.get(id);
      if (!parent || remaining-- === 0) return;
      if (parent.group) parents.push(id);
      id = parent.parent_id;
    }
    selectObject({
      id: object.id,
      groupPath: parents.reverse(),
      name:
        canEdit && !object.light && !object.skybox ? object.name : undefined,
    });
  }

  return (
    <details
      ref={details}
      name={menuName}
      onToggle={(event) => {
        if (!event.currentTarget.open) setMenu(null);
      }}
    >
      <summary
        ref={trigger}
        aria-label="Scene objects"
        className="flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-md border bg-background px-2 text-xs font-medium [&::-webkit-details-marker]:hidden"
      >
        <Layers className="size-3.5" aria-hidden />
        Scene objects
      </summary>
      <aside
        aria-labelledby={titleId}
        // The toolbar supplies the percentage height, and the viewport supplies cqh.
        className="absolute right-0 top-full mt-3 flex h-[calc(100cqh-100%-var(--project-timeline-inset,0px)-var(--spacing)*9)] min-h-0 w-[min(22rem,55cqw)] flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-xl"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
          <h2 id={titleId} className="text-sm font-semibold">
            Scene objects
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close scene objects"
            onClick={() => {
              if (details.current) details.current.open = false;
              setMenu(null);
              trigger.current?.focus({ preventScroll: true });
            }}
          >
            <X className="size-4" aria-hidden />
          </Button>
        </header>
        <div className="shrink-0 p-3">
          <Input
            type="search"
            aria-label="Search scene objects"
            placeholder="Search scene objects…"
            value={query}
            onChange={(event) => {
              setMenu(null);
              setQuery(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (
                event.key !== "Escape" ||
                event.nativeEvent.isComposing ||
                !query
              )
                return;
              event.preventDefault();
              setMenu(null);
              setQuery("");
            }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 text-xs">
          {models.isPending && (
            <p className="text-muted-foreground">Loading objects…</p>
          )}
          {models.error && (
            <p role="alert" className="text-destructive">
              Could not load scene objects.
            </p>
          )}
          {models.isSuccess && !filtered.size && (
            <p className="text-muted-foreground">
              {objects.length
                ? "No matching scene objects."
                : "No scene objects."}
            </p>
          )}
          <SceneObjectTree
            byParent={filtered}
            parentId={null}
            selectedIds={selectedIds}
            inScope={(id) =>
              !review && (canFocus || scope.selectionId(id) === id)
            }
            onSelect={selectRow}
            onEnter={(object) => {
              if (canFocus) enterSceneGroup(object.id, objects);
            }}
            onOpenMenu={
              canEdit && !review
                ? (object, position) => setMenu({ id: object.id, position })
                : undefined
            }
          />
          {deletion.error && (
            <p role="alert" className="mt-2 text-destructive">
              {deletion.error.message}
            </p>
          )}
        </div>
        <ContextMenu
          position={menuObject ? (menu?.position ?? null) : null}
          onClose={() => setMenu(null)}
          items={
            menuObject
              ? [
                  {
                    label: "Delete",
                    destructive: true,
                    disabled: hasChildren || deletion.isPending,
                    onSelect: () => {
                      if (hasChildren || deletion.isPending) return;
                      deletion.mutate({
                        type: "remove",
                        cloudId: menuObject.id,
                      });
                    },
                  },
                ]
              : []
          }
        />
      </aside>
    </details>
  );
}
