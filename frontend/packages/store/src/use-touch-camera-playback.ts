"use client";
import type { PlaybackState } from "@camera-path/types/editor-state";
import { useEditorStore } from "./store-provider";

const inactive: PlaybackState = { elapsed: 0, pathPosition: 0, playing: false };

/** Only mobile scroll-thumb synchronization needs React to see the cursor. */
export function useTouchCameraPlayback(mobile: boolean) {
  return useEditorStore((state) => (mobile ? state.playback : inactive));
}
