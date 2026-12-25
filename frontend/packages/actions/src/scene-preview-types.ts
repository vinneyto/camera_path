import type { LibraryAsset, LibraryAssetFile } from "@camera-path/types/api";

// Composition needs exact renderable files, not a Library catalogue record.
export type ScenePreviewAsset = Pick<LibraryAsset, "id" | "status"> & {
  primary_file_id: string | null;
  files: Pick<
    LibraryAssetFile,
    "id" | "format" | "size_bytes" | "download_url"
  >[];
};

export type ScenePreviewAccess = Readonly<{
  projectId: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
}>;
