"use client";

import { useEditorStore } from "./store-provider";

export function useDesktopCommentSelection() {
  return useEditorStore((state) => state.desktopCommentSelection);
}
