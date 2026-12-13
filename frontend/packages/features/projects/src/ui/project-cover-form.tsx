"use client";

import { useSetProjectCover } from "@camera-path/actions";
import { useLibraryCatalog } from "@camera-path/api/resources";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";

export function ProjectCoverForm({
  projectId,
  hasCover,
}: {
  projectId: string;
  hasCover: boolean;
}) {
  const library = useLibraryCatalog();
  const cover = useSetProjectCover(projectId);
  const [assetId, setAssetId] = useState("");
  const images = (library.data?.data ?? []).filter(
    (asset) =>
      asset.status === "ready" &&
      ["png", "jpg", "jpeg", "webp"].includes(asset.format) &&
      asset.size_bytes <= 20 * 1024 * 1024,
  );
  const canSubmit = images.some((image) => image.id === assetId);
  const error = cover.error ?? library.error;

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit && !cover.isPending) cover.mutate(assetId);
      }}
    >
      <label className="block space-y-1 text-sm">
        <span>Library image</span>
        <select
          className="min-h-10 w-full rounded-md border bg-background px-2"
          value={assetId}
          disabled={cover.isPending || images.length === 0}
          onChange={(event) => setAssetId(event.currentTarget.value)}
        >
          <option value="">
            {library.isPending
              ? "Loading images…"
              : images.length
                ? "Choose a library image"
                : "No eligible library images"}
          </option>
          {images.map((image) => (
            <option key={image.id} value={image.id}>
              {image.name}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-10"
          type="submit"
          disabled={!canSubmit || cover.isPending}
        >
          {hasCover ? "Replace cover" : "Set cover"}
        </Button>
        {hasCover && (
          <Button
            className="min-h-10"
            type="button"
            variant="outline"
            disabled={cover.isPending}
            onClick={() => cover.mutate(null)}
          >
            Remove cover
          </Button>
        )}
      </div>
      {cover.isPending && <p role="status">Updating project cover…</p>}
      {cover.isSuccess && (
        <p role="status">
          {hasCover ? "Project cover saved." : "Project cover removed."}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}
        </p>
      )}
    </form>
  );
}
