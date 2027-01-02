"use client";
import { useEditorStore } from "./store-provider";

/** Time-only writes must not re-render consumers of transport state. */
export function usePlaying() {
  return useEditorStore((state) => state.playback.playing);
}
