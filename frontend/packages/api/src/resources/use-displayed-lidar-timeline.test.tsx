// @vitest-environment happy-dom
import React, { type ReactNode } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useDisplayedLidarTimeline } from "./use-displayed-lidar-timeline";
import { FrameTrajectoryContext } from "./use-displayed-trajectory";

vi.mock("./use-compiled-trajectory-resource", () => ({
  useCompiledTrajectoryResource: () => ({ error: null }),
}));
vi.mock("./use-lidar-timeline-resource", () => ({
  useLidarTimelineResource: () => ({
    data: { data: { lidar_keyframe: { id: "saved" } } },
    error: null,
  }),
}));
vi.mock("@camera-path/store/use-preview-trajectory", () => ({
  usePreviewTrajectory: () => ({
    lidar_timeline: { lidar_keyframe: { id: "store-overlay" } },
  }),
}));

afterEach(cleanup);

it("uses the canvas frame's LiDAR envelope without changing the panel overlay", () => {
  const canonical = { revision: 1 } as CompiledTrajectory;
  const projected = { ...canonical, lidar_timeline: { lidar_keyframe: null } };
  const { result: panel } = renderHook(useDisplayedLidarTimeline);
  expect(panel.current.keyframe?.id).toBe("store-overlay");

  let trajectory = canonical;
  let readOnly = false;
  const { result: canvas, rerender } = renderHook(useDisplayedLidarTimeline, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <FrameTrajectoryContext.Provider
        value={{ trajectory, readOnly, error: null }}
      >
        {children}
      </FrameTrajectoryContext.Provider>
    ),
  });
  expect(canvas.current.trajectory).toBe(canonical);
  expect(canvas.current.keyframe?.id).toBe("saved");
  // A legacy route projection omits LiDAR just like an ordinary saved frame.
  trajectory = { ...canonical, revision: 2 };
  readOnly = true;
  rerender();
  expect(canvas.current.keyframe?.id).toBe("saved");

  trajectory = projected;
  rerender();
  expect(canvas.current.trajectory).toBe(projected);
  expect(canvas.current.keyframe).toBeNull();
  expect(panel.current.keyframe?.id).toBe("store-overlay");
});
