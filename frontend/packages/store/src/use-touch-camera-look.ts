"use client";
import { useEditorStore } from "./store-provider";

export function useTouchCameraLook() {
  return useEditorStore((state) => state.touchCameraLook);
}
