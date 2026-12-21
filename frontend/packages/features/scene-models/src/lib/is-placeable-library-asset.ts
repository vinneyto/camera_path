import type { LibraryAsset } from "@camera-path/types/api";

export function isPlaceableLibraryAsset(asset: LibraryAsset) {
  return (
    asset.status === "ready" &&
    (asset.format === "glb" || asset.format === "ply" || asset.format === "sog")
  );
}
