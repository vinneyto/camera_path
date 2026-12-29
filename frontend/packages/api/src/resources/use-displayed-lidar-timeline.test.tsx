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
const saved = vi.hoisted(() => ({
  etag: '"1"',
  keyframe: { id: "saved" } as { id: string } | null,
}));
vi.mock("./use-lidar-timeline-resource", () => ({
  useLidarTimelineResource: () => ({
    projectId: "p",
    data: {
      data: { lidar_keyframe: saved.keyframe },
      headers: new Headers({ ETag: saved.etag }),
    },
    error: null,
  }),
}));
vi.mock("@camera-path/store/use-preview-trajectory", () => ({
  usePreviewTrajectory: () => ({
    project_id: "p",
    revision: 1,
    lidar_timeline: { lidar_keyframe: { id: "store-overlay" } },
  }),
}));

afterEach(() => {
  cleanup();
  saved.etag = '"1"';
  saved.keyframe = { id: "saved" };
});

it("uses the canvas frame's LiDAR envelope without changing the panel overlay", () => {
  const canonical = { project_id: "p", revision: 1 } as CompiledTrajectory;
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
  expect(canvas.current.lidarTimelineConfirmed).toBe(true);
  // A legacy route projection omits LiDAR just like an ordinary saved frame.
  trajectory = { ...canonical, revision: 2 };
  readOnly = true;
  rerender();
  expect(canvas.current.keyframe).toBeUndefined();
  expect(canvas.current.lidarTimelineConfirmed).toBe(false);
  saved.etag = '"2"';
  rerender();
  expect(canvas.current.keyframe?.id).toBe("saved");

  trajectory = projected;
  rerender();
  expect(canvas.current.trajectory).toBe(projected);
  expect(canvas.current.keyframe).toBeNull();
  expect(canvas.current.lidarTimelineConfirmed).toBe(true);
  expect(panel.current.keyframe?.id).toBe("store-overlay");
});

it("does not confirm a cached null until its revision matches the displayed trajectory", () => {
  saved.keyframe = null;
  const trajectory = { project_id: "p", revision: 2 } as CompiledTrajectory;
  const { result, rerender } = renderHook(useDisplayedLidarTimeline, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <FrameTrajectoryContext.Provider
        value={{ trajectory, readOnly: false, error: null }}
      >
        {children}
      </FrameTrajectoryContext.Provider>
    ),
  });
  expect(result.current.keyframe).toBeUndefined();
  expect(result.current.lidarTimelineConfirmed).toBe(false);
  saved.etag = '"2"';
  rerender();
  expect(result.current.lidarTimelineConfirmed).toBe(true);
  expect(result.current.keyframe).toBeNull();
});
