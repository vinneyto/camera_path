"use client";
import type { SceneObject } from "@camera-path/types/api";
import { Folder } from "lucide-react";
import { ContextMenu } from "@camera-path/ui-kit";

type SceneObjectTreeProps = {
  byParent: ReadonlyMap<string | null, readonly SceneObject[]>;
  parentId: string | null;
  selectedIds: ReadonlySet<string>;
  inScope: (id: string) => boolean;
  onSelect: (object: SceneObject, additive: boolean) => void;
  onEnter?: (object: SceneObject) => void;
  deletion?: {
    scope: symbol;
    disabled: (id: string) => boolean;
    remove: (id: string) => void;
  };
};

export function SceneObjectTree({
  byParent,
  parentId,
  selectedIds,
  inScope,
  onSelect,
  onEnter,
  deletion,
}: SceneObjectTreeProps) {
  const children = byParent.get(parentId);
  if (!children?.length) return null;
  return (
    <ul
      className={
        parentId === null ? "space-y-1" : "ml-3 space-y-1 border-l pl-2"
      }
    >
      {children.map((object) => {
        const row = (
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
          >
            {object.group && (
              <Folder aria-hidden className="mr-1 inline size-3.5" />
            )}
            {object.name}
            {!object.visible && (
              <span className="ml-2 text-muted-foreground"> Hidden</span>
            )}
          </button>
        );
        return (
          <li key={object.id}>
            {deletion ? (
              <ContextMenu
                activation="contextmenu"
                scope={deletion.scope}
                trigger={row}
                items={[
                  {
                    id: "delete",
                    label: "Delete",
                    destructive: true,
                    disabled: deletion.disabled(object.id),
                  },
                ]}
                onSelect={() => deletion.remove(object.id)}
              />
            ) : (
              row
            )}
            <SceneObjectTree
              byParent={byParent}
              parentId={object.id}
              selectedIds={selectedIds}
              inScope={inScope}
              onSelect={onSelect}
              onEnter={onEnter}
              deletion={deletion}
            />
          </li>
        );
      })}
    </ul>
  );
}
