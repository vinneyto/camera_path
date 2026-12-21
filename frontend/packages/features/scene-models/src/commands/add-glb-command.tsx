"use client";
import { useCloudPlacement } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useLibraryCatalog } from "@camera-path/api/resources";
import { Command } from "@camera-path/commands";
import { isPlaceableLibraryAsset } from "../lib/is-placeable-library-asset";

export function AddGlbCommand() {
  const { canEdit } = useAuth();
  const library = useLibraryCatalog();
  const placement = useCloudPlacement();
  const assets =
    library.data?.data.filter(
      (asset) => isPlaceableLibraryAsset(asset) && asset.format === "glb",
    ) ?? [];
  if (!canEdit) return null;
  return (
    <Command
      id="scene-models.add-glb"
      label="Model: Add GLB"
      items={assets.map((asset) => ({ id: asset.id, label: asset.name }))}
      onSelectItem={(id) => {
        const asset = assets.find((item) => item.id === id);
        if (asset) placement.start(asset);
      }}
      loading={library.isPending}
      error={library.error ? "Could not load library models." : undefined}
      emptyMessage="Upload a GLB to the library first."
    />
  );
}
