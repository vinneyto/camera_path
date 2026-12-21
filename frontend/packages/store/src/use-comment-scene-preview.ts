"use client";

import { useEditorStore } from "./store-provider";

export function useCommentScenePreview() {
  return useEditorStore((state) => state.commentScenePreview);
}
