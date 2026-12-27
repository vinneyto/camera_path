"use client";
import { createContext, useContext } from "react";
import { usePreviewTrajectory } from "@camera-path/store/use-preview-trajectory";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useCompiledTrajectoryResource } from "./use-compiled-trajectory-resource";

// Only the viewport provides this value. Panels and dispatch guards continue
// to use the store's held display until the successor is acknowledged.
export const FrameTrajectoryContext = createContext<{
  trajectory: CompiledTrajectory | undefined;
  readOnly: boolean;
  error: Error | null;
} | null>(null);

/** A display-only overlay. The underlying query always remains canonical. */
export function useDisplayedTrajectory() {
  const frame = useContext(FrameTrajectoryContext);
  const saved = useCompiledTrajectoryResource();
  const preview = usePreviewTrajectory();
  return (
    frame ?? {
      trajectory: preview ? (preview as CompiledTrajectory) : saved.data?.data,
      readOnly: preview !== undefined,
      error: preview ? null : saved.error,
    }
  );
}
