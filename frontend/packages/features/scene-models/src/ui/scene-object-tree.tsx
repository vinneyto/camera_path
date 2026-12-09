"use client";
import type { SceneObject } from "@camera-path/types/api";

type SceneObjectTreeProps = {
  byParent: ReadonlyMap<string | null, readonly SceneObject[]>;
  parentId: string | null;
  selectedId: string | null;
  onSelect: (object: SceneObject) => void;
};

export function SceneObjectTree({
  byParent,
  parentId,
  selectedId,
  onSelect,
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
            aria-pressed={selectedId === object.id}
            className="w-full truncate rounded px-2 py-1 text-left hover:bg-muted aria-pressed:bg-accent aria-pressed:font-medium"
            title={object.name}
            onClick={() => onSelect(object)}
          >
            {object.name}
            {!object.visible && (
              <span className="ml-2 text-muted-foreground"> Hidden</span>
            )}
          </button>
          <SceneObjectTree
            byParent={byParent}
            parentId={object.id}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        </li>
      ))}
    </ul>
  );
}
