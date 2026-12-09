"use client";

import { useSetProjectCover } from "@camera-path/actions";
import { useGetProject } from "@camera-path/api/client/generated/client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useLibraryCatalog } from "@camera-path/api/resources";
import { useProjectId } from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";

export function ProjectCoverControl() {
  const { canEdit } = useAuth();
  const [open, setOpen] = useState(false);
  if (!canEdit) return null;
  return (
    <details
      className="text-xs"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer rounded px-1 py-1">Cover</summary>
      {open && <ProjectCoverForm />}
    </details>
  );
}

function ProjectCoverForm() {
  const projectId = useProjectId();
  const project = useGetProject(projectId);
  const library = useLibraryCatalog();
  const cover = useSetProjectCover(projectId);
  const [assetId, setAssetId] = useState("");
  const coverVersion =
    project.data?.status === 200 ? project.data.data.cover_version : null;
  const images = (library.data?.data ?? []).filter(
    (asset) =>
      asset.status === "ready" &&
      ["png", "jpg", "jpeg", "webp"].includes(asset.format) &&
      asset.size_bytes <= 20 * 1024 * 1024,
  );
  return (
    <form
      className="absolute right-2 top-full z-10 mt-1 w-[min(18rem,calc(100vw-1rem))] space-y-2 rounded-md border bg-background p-3 shadow-lg"
      onSubmit={(event) => {
        event.preventDefault();
        if (assetId) cover.mutate(assetId);
      }}
    >
      <label className="block">
        <span>Project cover</span>
        <select
          className="mt-1 w-full rounded border bg-background p-1.5"
          value={assetId}
          onChange={(event) => setAssetId(event.currentTarget.value)}
        >
          <option value="">
            {library.isPending ? "Loading images…" : "Choose a library image"}
          </option>
          {images.map((image) => (
            <option key={image.id} value={image.id}>
              {image.name}
            </option>
          ))}
        </select>
      </label>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={!assetId || cover.isPending}>
          {coverVersion ? "Replace cover" : "Set cover"}
        </Button>
        {coverVersion && (
          <Button
            size="sm"
            type="button"
            variant="outline"
            disabled={cover.isPending}
            onClick={() => cover.mutate(null)}
          >
            Remove
          </Button>
        )}
      </div>
      {cover.isSuccess && <p role="status">Project cover saved.</p>}
      {(cover.error || library.error) && (
        <p role="alert" className="text-destructive">
          {(cover.error ?? library.error)?.message}
        </p>
      )}
    </form>
  );
}
