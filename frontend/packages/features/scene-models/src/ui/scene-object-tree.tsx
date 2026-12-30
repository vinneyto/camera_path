"use client";
import type { SceneObject } from "@camera-path/types/api";
import { Folder } from "lucide-react";
import type { ContextMenuPosition } from "@camera-path/ui-kit";

type SceneObjectTreeProps = {
  byParent: ReadonlyMap<string | null, readonly SceneObject[]>;
  parentId: string | null;
  selectedIds: ReadonlySet<string>;
  inScope: (id: string) => boolean;
  onSelect: (object: SceneObject, additive: boolean) => void;
  onEnter?: (object: SceneObject) => void;
  onOpenMenu?: (object: SceneObject, position: ContextMenuPosition) => void;
};

export function SceneObjectTree({
  byParent,
  parentId,
  selectedIds,
  inScope,
  onSelect,
  onEnter,
  onOpenMenu,
}: SceneObjectTreeProps) {
  const children = byParent.get(parentId);
  if (!children?.length) return null;
  return (
    <ul
      className={
        parentId === null ? "space-y-1" : "ml-3 space-y-1 border-l pl-2"
      }
    >
      {children.map((object) => (
        <li key={object.id}>
          <button
            type="button"
            aria-pressed={selectedIds.has(object.id)}
            disabled={!inScope(object.id)}
            className="w-full truncate rounded px-2 py-1 text-left hover:bg-muted aria-pressed:bg-accent aria-pressed:font-medium"
            title={object.name}
            onClick={(event) =>
              onSelect(object, event.ctrlKey || event.metaKey || event.shiftKey)
            }
            onDoubleClick={(event) => {
              if (
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey &&
                object.group
              )
                onEnter?.(object);
            }}
            onContextMenu={
              onOpenMenu &&
              ((event) => {
                event.preventDefault();
                onOpenMenu(object, { x: event.clientX, y: event.clientY });
              })
            }
          >
            {object.group && (
              <Folder aria-hidden className="mr-1 inline size-3.5" />
            )}
            {object.name}
            {!object.visible && (
              <span className="ml-2 text-muted-foreground"> Hidden</span>
            )}
          </button>
          <SceneObjectTree
            byParent={byParent}
            parentId={object.id}
            selectedIds={selectedIds}
            inScope={inScope}
            onSelect={onSelect}
            onEnter={onEnter}
            onOpenMenu={onOpenMenu}
          />
        </li>
      ))}
    </ul>
  );
}
