"use client";

import { useCommentScenePreview } from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { useSceneModels } from "./use-scene-models";

const EMPTY: SceneObject[] = [];

// Rendering only: editors/inspectors must continue to use canonical queries.
export function useDisplayedSceneModels() {
  const scene = useSceneModels();
  const preview = useCommentScenePreview();
  const objects =
    preview &&
    (preview.restoring || preview.etag === scene.data?.headers.get("ETag"))
      ? preview.objects
      : (scene.data?.data ?? EMPTY);
  return { scene, objects, previewing: Boolean(preview) };
}
