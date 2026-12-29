// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import type { PlaybackTrajectory } from "@camera-path/types/timeline-views";
import { TrajectoryPlaybackLoop } from "./trajectory-playback-loop";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("resumes from selected elapsed time, keeps one RAF loop across updates, and stops on pause/end", () => {
  const callbacks = new Map<number, FrameRequestCallback>();
  let counter = 0;
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      callbacks.set(++counter, callback);
      return counter;
    }),
  );
  const cancel = vi.fn((id: number) => callbacks.delete(id));
  vi.stubGlobal("cancelAnimationFrame", cancel);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const trajectory: PlaybackTrajectory = {
    project_id: "p",
    revision: 1,
    total_length: 10,
    duration_seconds: 10,
    motion_profile: { default_speed: 1, keyframes: [] },
  };
  const { unmount } = render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <TrajectoryPlaybackLoop
          trajectory={trajectory}
          availability="present"
        />
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  const tick = (seconds: number) => {
    now += seconds * 1000;
    const pending = [...callbacks.values()];
    callbacks.clear();
    act(() => pending.forEach((callback) => callback(now)));
  };
  act(() => {
    actions.setPlaybackFrame({ elapsed: 4, pathPosition: 0.4 });
    actions.setPlaying(true);
  });
  tick(1);
  expect(store.getState().playback.elapsed).toBe(5);
  tick(1);
  expect(store.getState().playback.elapsed).toBe(6);
  expect(cancel).not.toHaveBeenCalled();
  expect(callbacks.size).toBe(1);
  act(() => actions.setPlaying(false));
  expect(callbacks.size).toBe(0);
  act(() => {
    actions.setPlaybackFrame({ elapsed: 8, pathPosition: 0.8 });
    actions.setPlaying(true);
  });
  tick(1);
  expect(store.getState().playback.elapsed).toBe(9);
  tick(2);
  expect(store.getState().playback).toEqual({
    elapsed: 10,
    pathPosition: 1,
    playing: false,
  });
  expect(callbacks.size).toBe(0);
  act(() => {
    actions.resetPlayback();
    actions.setPlaying(true);
  });
  expect(callbacks.size).toBe(1);
  unmount();
  expect(callbacks.size).toBe(0);
});

it("keeps running without a route and advances from a backward seek while playing", () => {
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callbacks.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => callbacks.delete(key));
  const store = createEditorStore();
  const actions = createEditorActions(store);
  render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <TrajectoryPlaybackLoop
          availability="present"
          trajectory={{
            project_id: "p",
            revision: 1,
            total_length: 0,
            duration_seconds: 0,
            motion_profile: { default_speed: 1, keyframes: [] },
            timeline: {
              duration_seconds: 10,
              camera_progress: null,
              depth_of_field: { kind: "depth_of_field", keys: [] },
            },
          }}
        />
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  function tick(milliseconds: number) {
    now += milliseconds;
    const pending = [...callbacks.values()];
    callbacks.clear();
    act(() => pending.forEach((callback) => callback(now)));
  }
  act(() => actions.setPlaying(true));
  tick(3000);
  expect(store.getState().playback.elapsed).toBe(3);
  act(() => actions.setPlaybackFrame({ elapsed: 1, pathPosition: 0 }));
  tick(500);
  expect(store.getState().playback.elapsed).toBe(1.5);
  act(() => actions.setPlaying(false));
  tick(1000);
  expect(store.getState().playback.elapsed).toBe(1.5);
  act(() => actions.setPlaying(true));
  tick(1500);
  expect(store.getState().playback.elapsed).toBe(3);
});

it("stops synchronously on confirmed emptiness and rejects the retired RAF even after a new Play", () => {
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.spyOn(performance, "now").mockReturnValue(0);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callbacks.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => callbacks.delete(key));
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const empty: PlaybackTrajectory = {
    project_id: "p",
    revision: 1,
    total_length: 0,
    duration_seconds: 0,
    motion_profile: { default_speed: 1, keyframes: [] },
    timeline: { duration_seconds: 120, camera_progress: null },
  };
  const dof: PlaybackTrajectory = {
    ...empty,
    timeline: {
      ...empty.timeline!,
      depth_of_field: { kind: "depth_of_field", keys: [] },
    },
  };
  const view = (
    availability: "present" | "absent" | "pending",
    trajectory: PlaybackTrajectory | null,
  ) => (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <TrajectoryPlaybackLoop
          trajectory={trajectory}
          availability={availability}
        />
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  const { rerender } = render(view("present", dof));
  act(() => {
    actions.setPlaybackFrame({ elapsed: 40, pathPosition: 0 });
    actions.setPlaying(true);
  });
  const retired = [...callbacks.values()][0];
  expect(retired).toBeDefined();
  rerender(view("absent", empty));
  expect(store.getState().playback).toEqual({
    elapsed: 40,
    pathPosition: 0,
    playing: false,
  });
  expect(callbacks.size).toBe(0);
  rerender(view("present", dof));
  expect(store.getState().playback.playing).toBe(false);
  expect(callbacks.size).toBe(0);

  act(() => actions.setPlaying(true));
  act(() => retired(1000));
  expect(store.getState().playback.elapsed).toBe(40);
  expect(callbacks.size).toBe(1);

  rerender(view("pending", null));
  expect(store.getState().playback).toMatchObject({
    elapsed: 40,
    playing: true,
  });
  expect(callbacks.size).toBe(0);
  rerender(view("present", dof));
  const active = [...callbacks.values()][0];
  callbacks.clear();
  act(() => active(2000));
  expect(store.getState().playback).toMatchObject({
    elapsed: 42,
    playing: true,
  });
});
