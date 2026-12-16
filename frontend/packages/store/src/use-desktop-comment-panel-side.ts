"use client";
import { useEditorStore } from "./store-provider";

export function useDesktopCommentPanelSide() {
  return useEditorStore((state) => state.desktopCommentPanelSide);
}
