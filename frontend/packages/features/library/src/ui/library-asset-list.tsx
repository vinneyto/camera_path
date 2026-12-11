"use client";
import { EditorOnly } from "../ports/editor-only";

import { useState } from "react";

import { useDeleteLibraryAssetsMutation } from "@camera-path/actions";
import { useLibraryCatalog } from "@camera-path/api/resources";
import { LibrarySelectionActions } from "@camera-path/feature-library/ui/library-selection-actions";
import { Checkbox } from "@camera-path/ui-kit";
import { ListCard } from "@camera-path/ui-kit/list-card";

export function LibraryAssetList() {
  const library = useLibraryCatalog();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const deletion = useDeleteLibraryAssetsMutation();

  if (library.isPending)
    return <p className="text-xs text-muted-foreground">Loading library…</p>;
  if (library.error) {
    return (
      <p className="text-xs text-destructive">Could not load the library.</p>
    );
  }

  const assets = library.data?.data ?? [];
  const selected = assets.filter((asset) => selectedIds.includes(asset.id));
  if (!assets.length) {
    return (
      <p className="rounded-lg border border-dashed p-8 text-center text-xs text-muted-foreground">
        No files yet.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <EditorOnly>
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs">
            <Checkbox
              disabled={deletion.isPending}
              aria-label="Select all library files"
              checked={selected.length === assets.length}
              indeterminate={
                selected.length > 0 && selected.length < assets.length
              }
              onChange={(event) =>
                setSelectedIds(
                  event.target.checked ? assets.map((asset) => asset.id) : [],
                )
              }
            />
            {selected.length} selected
          </label>
          <LibrarySelectionActions
            deletion={deletion}
            selected={selected}
            onDeleted={() => setSelectedIds([])}
          />
        </div>
      </EditorOnly>
      <ul className="space-y-2">
        {assets.map((asset) => (
          <li key={asset.id}>
            <ListCard
              href={`/library/${asset.id}`}
              title={asset.name}
              thumbnailUrl={asset.thumbnail_url}
              leading={
                <EditorOnly>
                  <label className="relative z-20 flex shrink-0 items-center self-stretch px-1">
                    <Checkbox
                      disabled={deletion.isPending}
                      aria-label={`Select ${asset.name}`}
                      checked={selectedIds.includes(asset.id)}
                      onChange={(event) =>
                        setSelectedIds((ids) =>
                          event.target.checked
                            ? [...ids, asset.id]
                            : ids.filter((id) => id !== asset.id),
                        )
                      }
                    />
                  </label>
                </EditorOnly>
              }
            >
              <p className="text-[11px] text-muted-foreground">
                {asset.format.toUpperCase()} ·{" "}
                {(asset.size_bytes / 1024 / 1024).toFixed(1)} MB ·{" "}
                {new Date(asset.created_at).toLocaleDateString()}
              </p>
              {["ply", "sog", "glb"].includes(asset.format) && (
                <p className="text-[11px] text-muted-foreground">
                  Rotation XYZ: {asset.default_rotation_deg.join("°, ")}° ·
                  Scale: {asset.default_scale}
                  {asset.default_offset.some((value) => value !== 0) &&
                    ` · Offset XYZ: ${asset.default_offset.join(", ")}`}
                </p>
              )}
              <div className="mt-1 flex flex-wrap gap-1">
                {asset.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded bg-muted px-1.5 text-[10px]"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </ListCard>
          </li>
        ))}
      </ul>
    </div>
  );
}
