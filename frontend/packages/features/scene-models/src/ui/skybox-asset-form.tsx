"use client";

import { useSceneObjectActionMutation } from "@camera-path/actions";
import { useLibraryCatalog } from "@camera-path/api/resources";
import type { SceneObject } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";

export function SkyboxAssetForm({ skybox }: { skybox?: SceneObject }) {
  const library = useLibraryCatalog();
  const mutation = useSceneObjectActionMutation();
  const currentAssetId = skybox?.library_asset_id ?? "";
  const [assetId, setAssetId] = useState(currentAssetId);
  const images = (library.data?.data ?? []).filter(
    (asset) =>
      asset.status === "ready" &&
      asset.files.some(
        (file) =>
          file.id === asset.primary_file_id &&
          file.format === "png" &&
          file.size_bytes <= 20 * 1024 * 1024,
      ),
  );
  const canSubmit =
    assetId !== currentAssetId && images.some((image) => image.id === assetId);
  const hasCurrent = images.some((image) => image.id === currentAssetId);
  return (
    <form
      className="mt-3 space-y-2 border-t pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit || mutation.isPending) return;
        if (skybox)
          mutation.mutate({
            type: "update",
            cloudId: skybox.id,
            changes: { library_asset_id: assetId },
          });
        else mutation.mutate({ type: "add-skybox", assetId });
      }}
    >
      <label className="block space-y-1">
        <span>Skybox Library image</span>
        <select
          className="h-8 w-full rounded-md border bg-background px-2"
          value={assetId}
          disabled={mutation.isPending || images.length === 0}
          onChange={(event) => setAssetId(event.currentTarget.value)}
        >
          <option value="" disabled>
            {library.isPending
              ? "Loading Library…"
              : images.length
                ? "Choose a Library PNG"
                : "No Library PNGs"}
          </option>
          {currentAssetId && !hasCurrent && (
            <option value={currentAssetId} disabled>
              {library.isPending
                ? "Loading current image…"
                : "Current image unavailable"}
            </option>
          )}
          {images.map((image) => (
            <option key={image.id} value={image.id}>
              {image.name}
            </option>
          ))}
        </select>
      </label>
      <p className="text-muted-foreground">
        Use an opaque RGB 2:1 panorama PNG (up to 4096 × 2048).
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          type="submit"
          disabled={!canSubmit || mutation.isPending}
        >
          {skybox ? "Replace image" : "Add skybox"}
        </Button>
        {skybox && (
          <>
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={mutation.isPending}
              onClick={() =>
                mutation.mutate({
                  type: "update",
                  cloudId: skybox.id,
                  changes: { visible: !skybox.visible },
                })
              }
            >
              {skybox.visible ? "Hide skybox" : "Show skybox"}
            </Button>
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={mutation.isPending}
              onClick={() =>
                mutation.mutate({ type: "remove", cloudId: skybox.id })
              }
            >
              Remove skybox
            </Button>
          </>
        )}
      </div>
      {(mutation.error ?? library.error) && (
        <p role="alert" className="text-destructive">
          {(mutation.error ?? library.error)?.message}
        </p>
      )}
    </form>
  );
}
